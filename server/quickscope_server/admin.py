"""Admin command line: ``python -m quickscope_server.admin <command>``.

There is no admin screen in v1. An admin is a GitHub user whose role is ``admin``;
``set-role`` can create the user ahead of their first sign-in.
"""

from __future__ import annotations

import argparse
import os
import sys
import uuid
from typing import Optional, Sequence

from sqlalchemy import Engine, func, insert, select, update

from quickscope_server import models
from quickscope_server.db import make_engine

ROLES = ("member", "admin")


def _parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="quickscope_server.admin")
    sub = p.add_subparsers(dest="command", required=True)
    role = sub.add_parser("set-role", help="Give a GitHub user a role (creates the user if needed)")
    role.add_argument("login")
    role.add_argument("role", choices=ROLES)
    for name, text in (("disable", "Disable a user: all their tokens stop working"), ("enable", "Re-enable a user")):
        cmd = sub.add_parser(name, help=text)
        cmd.add_argument("login")
    sub.add_parser("list", help="List users")
    return p


def _find(conn, login: str):
    return conn.execute(
        select(models.users).where(func.lower(models.users.c.github_login) == login.lower())
    ).mappings().first()


def run(argv: Sequence[str], engine: Engine) -> int:
    args = _parser().parse_args(argv)
    with engine.begin() as conn:
        if args.command == "set-role":
            row = _find(conn, args.login)
            if row is None:
                conn.execute(insert(models.users).values(id=uuid.uuid4(), github_login=args.login, role=args.role))
            else:
                conn.execute(update(models.users).where(models.users.c.id == row["id"]).values(role=args.role))
            print(f"{args.login} is now {args.role}")
            return 0
        if args.command in ("disable", "enable"):
            row = _find(conn, args.login)
            if row is None:
                print(f"No such user: {args.login}", file=sys.stderr)
                return 1
            value = func.now() if args.command == "disable" else None
            conn.execute(update(models.users).where(models.users.c.id == row["id"]).values(disabled_at=value))
            print(f"{row['github_login']} {'disabled' if args.command == 'disable' else 'enabled'}")
            return 0
        rows = conn.execute(select(models.users).order_by(models.users.c.github_login)).mappings().all()
        for r in rows:
            print(f"{r['github_login']:<30} {r['role']:<8} {'disabled' if r['disabled_at'] else ''}".rstrip())
        return 0


def main(argv: Optional[Sequence[str]] = None) -> int:
    url = os.environ.get("DATABASE_URL")
    if not url:
        print("DATABASE_URL is required", file=sys.stderr)
        return 1
    return run(sys.argv[1:] if argv is None else argv, make_engine(url))


if __name__ == "__main__":
    raise SystemExit(main())
