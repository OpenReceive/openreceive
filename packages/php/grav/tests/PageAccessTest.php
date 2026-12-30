<?php

declare(strict_types=1);

namespace OpenReceiveGrav\Tests;

use Grav\Common\Data\Data;
use Grav\Common\Grav;
use Grav\Common\Page\Interfaces\PageInterface;
use Grav\Common\User\Interfaces\UserInterface;
use OpenReceiveGrav\Runtime;
use PHPUnit\Framework\TestCase;

require_once __DIR__ . '/Fixtures/Grav.php';

/**
 * A page behind the site's access rules sells and opens nothing to a visitor
 * who may not read it. Grav's Login plugin applies a page's `access:` once
 * the page is routed; the plugin's own routes answer before that, so the page
 * lookup asks Login itself.
 */
final class PageAccessTest extends TestCase
{
    /** @var list<array{route: string, parent_acl: mixed, protect: mixed}> what Login was asked */
    private array $asked = [];

    protected function setUp(): void
    {
        $members = self::page('/members/guide', ['access' => ['site.members' => true], 'login' => ['parent_acl' => true]]);
        $open = self::page('/blog/post', []);
        $draft = self::page('/blog/draft', [], false);
        Grav::$services = [
            'pages' => new class([$members, $open, $draft]) {
                /** @param list<PageInterface> $pages */
                public function __construct(private readonly array $pages)
                {
                }

                public function find(string $route, bool $all = false): ?PageInterface
                {
                    foreach ($this->pages as $page) {
                        if ($page->rawRoute() === $route) {
                            return $page;
                        }
                    }
                    return null;
                }
            },
            'config' => new Data(['plugins.login' => ['parent_acl' => false, 'protect_protected_page_media' => true]]),
        ];
    }

    protected function tearDown(): void
    {
        Grav::$services = [];
    }

    /** @param array<string, mixed> $header */
    private static function page(string $route, array $header, bool $published = true): PageInterface
    {
        return new class($route, (object) $header, $published) implements PageInterface {
            public function __construct(private readonly string $route, private readonly object $header, private readonly bool $published)
            {
            }

            public function published(): bool
            {
                return $this->published;
            }

            public function rawRoute(): string
            {
                return $this->route;
            }

            public function header(): object
            {
                return $this->header;
            }
        };
    }

    /** Login as the site has it: the visitor, and its answer for a page with `access:` rules. */
    private function login(bool $member): void
    {
        Grav::$services['user'] = new class implements UserInterface {
        };
        Grav::$services['login'] = new class($member, $this->asked) {
            /** @param list<array{route: string, parent_acl: mixed, protect: mixed}> $asked */
            public function __construct(private readonly bool $member, private array &$asked)
            {
            }

            public function isUserAuthorizedForPage(UserInterface $user, PageInterface $page, ?Data $config = null): bool
            {
                $this->asked[] = ['route' => $page->rawRoute(), 'parent_acl' => $config?->get('parent_acl'), 'protect' => $config?->get('protect_protected_page_media')];
                return !isset($page->header()->access) || $this->member;
            }
        };
    }

    public function testAVisitorWhoMayNotReadAPageFindsNothingToBuyOnIt(): void
    {
        $this->login(member: false);

        self::assertNull(Runtime::page('/members/guide'), 'a page behind access rules');
        self::assertNotNull(Runtime::page('/blog/post'), 'a page with no rules sells to everybody');
        self::assertSame(
            ['route' => '/members/guide', 'parent_acl' => true, 'protect' => true],
            $this->asked[0],
            'Login is asked with its settings and the page\'s own login: header over them',
        );
        self::assertSame(['route' => '/blog/post', 'parent_acl' => false, 'protect' => true], $this->asked[1]);
    }

    public function testAVisitorWhoMayReadThePageBuysOnIt(): void
    {
        $this->login(member: true);

        self::assertSame('/members/guide', Runtime::page('/members/guide')?->rawRoute());
    }

    public function testASiteWithoutLoginHasNoAccessRules(): void
    {
        self::assertSame('/members/guide', Runtime::page('/members/guide')?->rawRoute());
        self::assertSame('/blog/post', Runtime::page('/blog/post')?->rawRoute());
    }

    public function testAnUnpublishedOrUnknownPageIsStillNoPage(): void
    {
        $this->login(member: true);

        self::assertNull(Runtime::page('/blog/draft'));
        self::assertNull(Runtime::page('/nowhere'));
        self::assertNull(Runtime::page(''));
        self::assertSame([], $this->asked, 'Login is not asked about a page that is not there');
    }
}
