<?php

declare(strict_types=1);

namespace OpenReceiveThirtyBees;

/**
 * The shop's database link has one PDO error mode and two kinds of user.
 * thirty bees runs it silent: its Db class reads a failure from the return
 * value, retries a deadlock itself, and other modules rely on a failed query
 * not throwing. The engine needs failures thrown, above all inside its
 * settlement transaction, where a silently retried statement would commit
 * without the rest. So each kind of work runs in its own mode, and the mode
 * it found is put back after it.
 */
final class ErrorMode
{
    /**
     * @template T
     * @param callable(): T $work
     * @return T
     */
    public static function throwing(\PDO $link, callable $work): mixed
    {
        return self::during($link, \PDO::ERRMODE_EXCEPTION, $work);
    }

    /**
     * @template T
     * @param callable(): T $work
     * @return T
     */
    public static function silent(\PDO $link, callable $work): mixed
    {
        return self::during($link, \PDO::ERRMODE_SILENT, $work);
    }

    private static function during(\PDO $link, int $mode, callable $work): mixed
    {
        $before = $link->getAttribute(\PDO::ATTR_ERRMODE);
        $link->setAttribute(\PDO::ATTR_ERRMODE, $mode);
        try {
            return $work();
        } finally {
            $link->setAttribute(\PDO::ATTR_ERRMODE, $before);
        }
    }
}
