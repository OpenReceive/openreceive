"""The `openreceive` console script: scaffold output for the three dialects
and the Alembic revision, the doctor's secret discipline and exit codes,
`--app` resolution against a FastAPI host, and the reconcile verb."""

from __future__ import annotations

import io
import os
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any

import pytest

from openreceive.cli import run
from openreceive.nwc.errors import WalletError
from openreceive.nwc.uri import SCHEME

PUBKEY = "a" * 64
SECRET = "b" * 64
RELAY = "wss://relay.test.openreceive.local"
NWC_URI = f"{SCHEME}://{PUBKEY}?relay={RELAY}&secret={SECRET}"


# Doctor reads .env from its cwd, and the repo root keeps live codes in .env.
# Every call runs from an empty directory unless it says otherwise.
EMPTY_CWD = Path(tempfile.mkdtemp(prefix="openreceive-cli-cwd-"))


def cli(argv: list[str], **kwargs: Any) -> tuple[int, str, str]:
    out, err = io.StringIO(), io.StringIO()
    kwargs.setdefault("env", {})
    kwargs.setdefault("cwd", EMPTY_CWD)
    code = run(argv, stdout=out, stderr=err, **kwargs)
    return code, out.getvalue(), err.getvalue()


# ------------------------------------------------------------------ scaffold


@pytest.mark.parametrize(
    ("dialect", "marker", "seed"),
    [
        ("postgres", "BIGSERIAL", "ON CONFLICT (key) DO NOTHING"),
        ("sqlite", "INTEGER NOT NULL", "INSERT OR IGNORE INTO openreceive_meta"),
        ("mysql", "`key`", "INSERT IGNORE INTO openreceive_meta"),
    ],
)
def test_scaffold_sql_renders_both_tables_per_dialect(dialect: str, marker: str, seed: str) -> None:
    code, out, err = cli(["scaffold", "payments", "--sql", "--dialect", dialect])
    assert code == 0 and err == ""
    assert "CREATE TABLE openreceive_payments" in out
    assert "CREATE TABLE openreceive_meta" in out
    assert marker in out and seed in out
    assert "Fulfilling exactly once" in out  # the shared note rides along
    assert out.rstrip().endswith(";")


def test_scaffold_sql_honours_table_names() -> None:
    code, out, _ = cli(
        [
            "scaffold",
            "payments",
            "--sql",
            "--dialect",
            "sqlite",
            "--table-name",
            "pay_attempts",
            "--meta-table-name",
            "pay_meta",
        ]
    )
    assert code == 0
    assert "CREATE TABLE pay_attempts" in out and "CREATE TABLE pay_meta" in out
    assert "openreceive_payments" not in out.replace("-- OpenReceive", "")


def test_scaffold_alembic_writes_a_frozen_revision(tmp_path: Path) -> None:
    code, out, err = cli(
        [
            "scaffold",
            "payments",
            "--alembic",
            "--dialect",
            "sqlite",
            "--revision",
            "0123456789ab",
            "--down-revision",
            "deadbeef1234",
        ],
        cwd=tmp_path,
    )
    assert code == 0, err
    path = tmp_path / "alembic/versions/0123456789ab_openreceive_payments.py"
    assert path.exists() and "Wrote alembic/versions/0123456789ab_openreceive_payments.py" in out
    source = path.read_text()
    assert 'revision = "0123456789ab"' in source
    assert 'down_revision = "deadbeef1234"' in source
    assert "op.execute(" in source and "CREATE TABLE openreceive_payments" in source
    assert 'op.drop_table("openreceive_payments")' in source
    compile(source, str(path), "exec")  # valid Python
    # Rendered at scaffold time, never re-rendered by the library later.
    assert "payments_ddl_statements" not in source

    # A second run refuses to clobber the file without --force.
    code, _, err = cli(
        ["scaffold", "payments", "--alembic", "--revision", "0123456789ab"], cwd=tmp_path
    )
    assert code == 1 and "exists; pass --force" in err
    code, out, _ = cli(
        ["scaffold", "payments", "--alembic", "--revision", "0123456789ab", "--force"],
        cwd=tmp_path,
    )
    assert code == 0 and "down_revision is None" in out


@pytest.mark.parametrize(
    "argv",
    [
        ["scaffold", "payments"],
        ["scaffold", "payments", "--sql", "--alembic"],
        ["scaffold", "payments", "--sql", "--dialect", "oracle"],
        ["scaffold", "tables"],
        ["frobnicate"],
    ],
)
def test_usage_mistakes_exit_2(argv: list[str]) -> None:
    code, _, err = cli(argv)
    assert code == 2 and "Usage: openreceive" in err


# -------------------------------------------------------------------- doctor


class ReceiveOnlyWallet:
    def __init__(self, uri: str) -> None:
        self.uri = uri
        self.closed = False

    def preflight(self) -> dict[str, Any]:
        return {"methods": ["make_invoice", "list_transactions"], "encryption": ["nip44_v2"]}

    def list_transactions(self, params: dict[str, Any]) -> dict[str, Any]:
        self.proof = params
        return {"transactions": []}

    def close(self) -> None:
        self.closed = True


def test_doctor_proves_the_wallet_accepts_the_code_by_reading_one_row() -> None:
    wallets: list[ReceiveOnlyWallet] = []

    def factory(uri: str) -> ReceiveOnlyWallet:
        wallets.append(ReceiveOnlyWallet(uri))
        return wallets[-1]

    code, out, err = cli(["doctor"], env={"NWC_URI": NWC_URI}, wallet_client_factory=factory)
    assert code == 0, out + err
    assert wallets[0].proof == {"limit": 1}


@pytest.mark.parametrize(
    ("wallet_code", "expected"),
    [
        ("UNAUTHORIZED", "wallet: the wallet refused this code (UNAUTHORIZED)"),
        ("TIMEOUT", "did not answer a signed request"),
    ],
)
def test_doctor_fails_when_the_wallet_will_not_accept_a_readable_code(
    wallet_code: str, expected: str
) -> None:
    class Refusing(ReceiveOnlyWallet):
        def list_transactions(self, params: dict[str, Any]) -> dict[str, Any]:
            raise WalletError(wallet_code, "no wallet connected for this key")

    code, out, err = cli(["doctor"], env={"NWC_URI": NWC_URI}, wallet_client_factory=Refusing)
    assert code == 1, out + err
    assert expected in out
    assert "wallet: reachable" not in out


def test_doctor_never_prints_a_secret() -> None:
    wallets: list[ReceiveOnlyWallet] = []

    def factory(uri: str) -> ReceiveOnlyWallet:
        wallets.append(ReceiveOnlyWallet(uri))
        return wallets[-1]

    code, out, err = cli(["doctor"], env={"NWC_URI": NWC_URI}, wallet_client_factory=factory)
    assert code == 0, out + err
    assert "NWC_URI: present-redacted" in out
    assert (
        "wallet: reachable, receive-only: none of its methods can send (make_invoice, list_transactions)"
        in out
    )
    assert SECRET not in out and SCHEME not in out and PUBKEY not in out
    assert wallets and wallets[0].uri == NWC_URI and wallets[0].closed


def test_doctor_exit_codes_and_debug_report() -> None:
    code, out, _ = cli(["doctor", "--offline"], env={})
    assert code == 1 and "NWC_URI: missing" in out and "wallet: probe skipped (--offline)" in out
    code, out, _ = cli(["debug-report", "--offline"], env={})
    assert code == 0 and "OpenReceive debug-report" in out
    code, out, _ = cli(["doctor", "--offline"], env={"NWC_URI": "not-a-code"})
    assert (
        code == 1 and "not a valid NWC code" in out and "not-a-code" not in out.split("\n")[3][:8]
    )


def test_doctor_suggests_the_skills_install_only_when_no_skill_is_installed(
    tmp_path: Path,
) -> None:
    # A merchant with the Claude Code plugin saw doctor say to install the skills again.
    project, home = tmp_path / "shop", tmp_path / "home"
    project.mkdir()

    def skills_line(env: dict[str, str] | None = None) -> str:
        _, out, _ = cli(["doctor", "--offline"], cwd=project, env=env or {})
        return next(line for line in out.split("\n") if line.startswith("Agent skills:"))

    def enable(file: Path, enabled: bool) -> None:
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(
            f'{{"enabledPlugins": {{"openreceive@openreceive": {str(enabled).lower()}}}}}'
        )

    assert "optional" in skills_line() and "`openreceive skills install`" in skills_line()
    enable(home / ".claude" / "settings.json", True)
    assert skills_line({"HOME": str(home)}) == (
        "Agent skills: installed (~/.claude/settings.json enables the openreceive plugin)"
    )
    enable(project / ".claude" / "settings.local.json", False)
    assert "optional" in skills_line()
    enable(project / ".claude" / "settings.json", True)
    assert skills_line() == (
        "Agent skills: installed (.claude/settings.json enables the openreceive plugin)"
    )
    skill = project / ".agents" / "skills" / "integrate-openreceive" / "SKILL.md"
    skill.parent.mkdir(parents=True)
    skill.write_text("---\n")
    assert skills_line() == "Agent skills: installed (.agents/skills/integrate-openreceive)"


def test_doctor_reads_dot_env_without_overriding_the_environment(tmp_path: Path) -> None:
    other = NWC_URI.replace(PUBKEY, "c" * 64)
    (tmp_path / ".env").write_text(
        f"# the shop's codes\nexport SESSION_SECRET='not-a-code'\nNWC_URI={NWC_URI}\n"
    )
    probed: list[str] = []

    def factory(uri: str) -> ReceiveOnlyWallet:
        probed.append(uri)
        return ReceiveOnlyWallet(uri)

    code, out, err = cli(["doctor"], cwd=tmp_path, wallet_client_factory=factory)
    assert code == 0, out + err
    assert probed == [NWC_URI]
    assert "env file: .env\n" in out and "NWC_URI: present-redacted" in out
    assert SECRET not in out + err and PUBKEY not in out + err

    code, out, _ = cli(
        ["doctor"], cwd=tmp_path, env={"NWC_URI": other}, wallet_client_factory=factory
    )
    assert code == 0 and probed[-1] == other

    code, out, _ = cli(["doctor", "--offline"])
    assert code == 1 and f"env file: none (.env not found in {EMPTY_CWD})" in out


def test_env_file_names_another_file_and_a_missing_one_is_an_error(tmp_path: Path) -> None:
    (tmp_path / ".env.local").write_text(f'NWC_URI="{NWC_URI}"  \n')
    code, out, err = cli(["doctor", "--offline", "--env-file", ".env.local"], cwd=tmp_path)
    assert code == 0, out + err
    assert "env file: .env.local" in out

    for argv in (["doctor"], ["debug-report"], ["reconcile"], ["notifications"]):
        code, out, err = cli([*argv, "--env-file", ".env.prod"], cwd=tmp_path)
        assert code == 1 and err == f"--env-file .env.prod: no such file in {tmp_path}\n", argv


def test_env_file_values_reach_the_process_environment(tmp_path: Path) -> None:
    # The app --app imports reads os.environ, as it does under uvicorn --env-file.
    name = "OPENRECEIVE_TEST_FROM_ENV_FILE"
    (tmp_path / ".env").write_text(f"{name}=a&b # trailing comment\n")
    try:
        code, _, _ = cli(["debug-report", "--offline"], cwd=tmp_path, env=None)
        assert code == 0 and os.environ[name] == "a&b"
    finally:
        os.environ.pop(name, None)


def test_doctor_url_probe_reports_an_unreachable_app() -> None:
    code, out, _ = cli(
        ["doctor", "--offline", "--url", "http://127.0.0.1:9"], env={"NWC_URI": NWC_URI}
    )
    assert code == 1
    assert "routes: http://127.0.0.1:9/openreceive/__openreceive_doctor_probe unreachable" in out


# ---------------------------------------------------------- --app resolution

HOST_MODULE = """
from fastapi import FastAPI
from sqlalchemy import create_engine
from openreceive.fastapi import openreceive_lifespan, openreceive_router
from openreceive.server import Host
from openreceive.storage.sql import SqlPaymentRepository
from openreceive.testing import FakeSwapProvider, FakeWallet, StaticPriceProvider

engine = create_engine("sqlite:///{db}")
{migrate}
host = Host(amount_for=lambda reference: {{"sats": 1000}}, authorize=lambda ctx: True, on_paid=lambda s: None)
router = openreceive_router(
    host, engine=engine, nwc_client=FakeWallet(), price_provider=StaticPriceProvider(),
    swap_providers=[FakeSwapProvider()],
)
app = FastAPI(lifespan=openreceive_lifespan(host, engine=engine, lazy=True))
app.include_router(router, prefix="/openreceive")

def factory():
    return router.openreceive.app


class FlaskStyle:
    # The Flask quickstart's OpenReceiveFlask as the CLI sees it: host and
    # repository read without the wallet, start() and app build the stack.
    def __init__(self):
        self.host = host
        self.repository = SqlPaymentRepository(engine)

    def start(self):
        return router.openreceive.app

    app = property(start)


flask_style = FlaskStyle()
"""


@pytest.fixture
def host_module(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    db = tmp_path / "shop.sqlite3"
    (tmp_path / "shopmod.py").write_text(
        HOST_MODULE.format(db=db, migrate="SqlPaymentRepository(engine).create_tables()")
    )
    (tmp_path / "unmigrated.py").write_text(
        HOST_MODULE.format(db=tmp_path / "empty.sqlite3", migrate="")
    )
    monkeypatch.chdir(tmp_path)
    monkeypatch.syspath_prepend(str(tmp_path))
    for name in ("shopmod", "unmigrated"):
        sys.modules.pop(name, None)
    return tmp_path


def test_doctor_with_app_checks_tables_and_host(host_module: Path) -> None:
    env = {"NWC_URI": NWC_URI}
    for target in ("shopmod:app", "shopmod:router", "shopmod:factory", "shopmod:flask_style"):
        code, out, err = cli(["doctor", "--offline", "--app", target], env=env)
        assert code == 0, target + out + err
        assert "database: openreceive_payments and openreceive_meta present" in out
        assert "host: amount_for, authorize and on_paid are set" in out

    code, out, _ = cli(["doctor", "--offline", "--app", "unmigrated:app"], env=env)
    assert code == 1 and "database:" in out and "present" not in out.split("database:")[1]

    code, out, _ = cli(["doctor", "--offline", "--app", "shopmod:host"], env=env)
    assert code == 1 and "app: --app shopmod:host is a Host, which has no database" in out

    code, _, err = cli(["doctor", "--offline", "--app", "shopmod"], env=env)
    assert code == 2 and "module:attr" in err


def test_doctor_db_url_checks_the_tables(host_module: Path) -> None:
    import importlib

    importlib.import_module("shopmod")  # creates and migrates shop.sqlite3
    code, out, _ = cli(
        ["doctor", "--offline", "--db", f"sqlite:///{host_module / 'shop.sqlite3'}"],
        env={"NWC_URI": NWC_URI},
    )
    assert code == 0 and "database: openreceive_payments and openreceive_meta present" in out


def test_reconcile_runs_one_pass(host_module: Path) -> None:
    code, out, err = cli(["reconcile", "--app", "shopmod:app"], env={})
    assert code == 0, err
    assert out == "openreceive reconcile: 0 pending attempt(s) checked (none)\n"
    code, _, err = cli(["reconcile"], env={})
    assert code == 2 and "needs --app" in err


RELAY_DOWN_MODULE = """
from fastapi import FastAPI
from sqlalchemy import create_engine
from openreceive.fastapi import openreceive_lifespan, openreceive_router
from openreceive.nwc.errors import WalletError
from openreceive.server import Host
from openreceive.storage.sql import SqlPaymentRepository
from openreceive.testing import FakeWallet, StaticPriceProvider


class RelayDown(FakeWallet):
    def preflight(self):
        raise WalletError("WALLET_UNAVAILABLE", "connect: could not connect to wss://relay.test")


engine = create_engine("sqlite:///{db}")
SqlPaymentRepository(engine).create_tables()
host = Host(amount_for=lambda reference: None, authorize=lambda ctx: True, on_paid=lambda s: None)
router = openreceive_router(
    host, engine=engine, nwc_client=RelayDown(), price_provider=StaticPriceProvider(),
    swap_providers=[],
)
app = FastAPI(lifespan=openreceive_lifespan(host, engine=engine, lazy=True))
app.include_router(router, prefix="/openreceive")
"""


def test_reconcile_exits_1_when_the_wallet_relay_does_not_answer(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (tmp_path / "relaydown.py").write_text(RELAY_DOWN_MODULE.format(db=tmp_path / "down.sqlite3"))
    monkeypatch.chdir(tmp_path)
    monkeypatch.syspath_prepend(str(tmp_path))
    sys.modules.pop("relaydown", None)
    code, out, err = cli(["reconcile", "--app", "relaydown:app"], env={})
    assert code == 1 and out == ""
    assert err == (
        "openreceive reconcile: the wallet check has not passed "
        "(WalletError: connect: could not connect to wss://relay.test). "
        "Nothing was checked; run it again once the wallet's relay answers.\n"
    )


def test_django_discovery_without_the_adapter_is_a_clear_error() -> None:
    # A subprocess: pytest-django has already configured Django in THIS process
    # (tests/django), and django.setup() ignores the env var once settings are
    # configured — so the "nonexistent settings" path can only be observed in a
    # fresh interpreter.
    completed = subprocess.run(
        [sys.executable, "-m", "openreceive.cli", "reconcile"],
        env={**os.environ, "DJANGO_SETTINGS_MODULE": "nonexistent.settings"},
        capture_output=True,
        text=True,
        check=False,
    )
    code, err = completed.returncode, completed.stderr
    assert code == 1, err
    assert "DJANGO_SETTINGS_MODULE is set" in err or "openreceive.django" in err


def test_help_exits_0() -> None:
    code, out, _ = cli(["--help"])
    assert code == 0 and "scaffold payments" in out
    assert os.environ.get("NWC_URI", "") not in out or not os.environ.get("NWC_URI")


def test_skills_install_replaces_only_our_skills_and_respects_dir(tmp_path: Path) -> None:
    for directory in (".agents/skills", ".claude/skills", str(tmp_path / "absolute skills")):
        target = tmp_path / directory
        unrelated = target / "other/SKILL.md"
        unrelated.parent.mkdir(parents=True)
        unrelated.write_text("keep")
        args = ["skills", "install"]
        if directory != ".agents/skills":
            args += ["--dir", directory]
        code, out, err = cli(args, cwd=tmp_path)
        assert code == 0 and err == ""
        for name in ("integrate-openreceive", "debug-openreceive-payment"):
            installed = target / name / "SKILL.md"
            original = installed.read_text()
            assert f"name: {name}" in original
            assert str(target / name) in out
            (target / name / "obsolete.md").write_text("old")
            installed.write_text("old")
        code, out, err = cli(args, cwd=tmp_path)
        assert code == 0 and err == ""
        for name in ("integrate-openreceive", "debug-openreceive-payment"):
            assert not (target / name / "obsolete.md").exists()
            assert f"name: {name}" in (target / name / "SKILL.md").read_text()
        assert (target / "integrate-openreceive/references/php.md").is_file()
        assert unrelated.read_text() == "keep"
        assert "--dir .claude/skills" in out


def test_the_package_says_it_is_typed() -> None:
    # PEP 561: without the marker a type checker ignores the package's own
    # annotations and reads every OpenReceive call in a host's code as Any.
    import openreceive

    package = Path(openreceive.__file__).parent
    assert (package / "py.typed").is_file()
    # The wheel lists what it carries by pattern, and `*.py` does not match the marker.
    pyproject = (package.parents[1] / "pyproject.toml").read_text(encoding="utf-8")
    assert '"src/openreceive/py.typed"' in pyproject
