<?php

declare(strict_types=1);

namespace OpenReceiveLiteCart;

/**
 * The one file this module writes, data/openreceive.inc.php: the key its
 * codes are sealed under, so a copy of the database alone reveals none, and
 * the shop's address, which the command line cannot see. LiteCart refuses web
 * requests for the data folder, and requesting the file runs its first line,
 * which prints nothing.
 */
final class ShopFile
{
    private const GUARD = "<?php http_response_code(404); exit; ?>\n";

    public function __construct(private readonly string $path)
    {
    }

    /** The key, or '' before the module made one. */
    public function key(): string
    {
        return $this->read()['key'] ?? '';
    }

    /** The shop's address with a trailing slash, or '' while unknown. */
    public function url(): string
    {
        return $this->read()['url'] ?? '';
    }

    /** The key, made on first use. A key is never replaced: the saved codes open only with it. */
    public function ensureKey(): string
    {
        $values = $this->read();
        if (($values['key'] ?? '') === '') {
            $values['key'] = bin2hex(random_bytes(32));
            $this->write($values);
        }
        return $values['key'];
    }

    public function rememberUrl(string $url): void
    {
        if (!preg_match('#\Ahttps?://[A-Za-z0-9.\-]+(?::[0-9]{1,5})?(?:/[A-Za-z0-9._~\-]+)*/\z#', $url)) {
            throw new \InvalidArgumentException('The shop\'s address must look like https://shop.example/ and end with a slash.');
        }
        $values = $this->read();
        if (($values['url'] ?? '') !== $url) {
            $this->write(['url' => $url] + $values);
        }
    }

    /** @return array<string, string> */
    private function read(): array
    {
        $raw = is_file($this->path) ? file_get_contents($this->path) : '';
        if ($raw === '') {
            return [];
        }
        $values = is_string($raw) && str_starts_with($raw, self::GUARD) ? json_decode(substr($raw, strlen(self::GUARD)), true) : null;
        if (!is_array($values)) {
            throw new \RuntimeException($this->path . ' cannot be read. Run the command as the web server\'s user, or restore the file from a backup.');
        }
        return array_filter($values, is_string(...));
    }

    /** @param array<string, string> $values */
    private function write(array $values): void
    {
        $folder = dirname($this->path);
        $temporary = @tempnam($folder, 'or-');
        // tempnam falls back to the system's folder when this one refuses, which would leave the file there.
        if ($temporary === false || dirname($temporary) !== $folder) {
            if (is_string($temporary)) {
                unlink($temporary);
            }
            throw new \RuntimeException("{$folder} is not writable, so OpenReceive cannot keep its key there. Let the web server's user write to it.");
        }
        // tempnam makes it readable by its owner alone. It keeps the folder's owner, also when root ran the command.
        @chown($temporary, (int) fileowner($folder));
        if (file_put_contents($temporary, self::GUARD . json_encode($values, JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR)) === false || !rename($temporary, $this->path)) {
            throw new \RuntimeException("OpenReceive could not write {$this->path}.");
        }
    }
}
