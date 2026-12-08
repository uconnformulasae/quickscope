"""Admin command line: ``python -m quickscope_server.admin <command>``.

There is no admin screen in v1. An admin is a UConn NetID whose role is ``admin``;
``set-role`` can create the user ahead of their first sign-in. NetIDs are kept in lower case.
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
    role = sub.add_parser("set-role", help="Give a NetID a role (creates the user if needed)")
    role.add_argument("netid")
    role.add_argument("role", choices=ROLES)
    for name, text in (("disable", "Disable a user: all their tokens stop working"), ("enable", "Re-enable a user")):
        cmd = sub.add_parser(name, help=text)
        cmd.add_argument("netid")
    sub.add_parser("list", help="List users")
    return p


def _find(conn, netid: str):
    return conn.execute(
        select(models.users).where(func.lower(models.users.c.netid) == netid.lower())
    ).mappings().first()


def run(argv: Sequence[str], engine: Engine) -> int:
    args = _parser().parse_args(argv)
    with engine.begin() as conn:
        if args.command == "set-role":
            row = _find(conn, args.netid)
            if row is None:
                conn.execute(insert(models.users).values(id=uuid.uuid4(), netid=args.netid.lower(), role=args.role))
            else:
                conn.execute(update(models.users).where(models.users.c.id == row["id"]).values(role=args.role))
            print(f"{args.netid.lower()} is now {args.role}")
            return 0
        if args.command in ("disable", "enable"):
            row = _find(conn, args.netid)
            if row is None:
                print(f"No such user: {args.netid}", file=sys.stderr)
                return 1
            value = func.now() if args.command == "disable" else None
            conn.execute(update(models.users).where(models.users.c.id == row["id"]).values(disabled_at=value))
            print(f"{row['netid']} {'disabled' if args.command == 'disable' else 'enabled'}")
            return 0
        rows = conn.execute(select(models.users).order_by(models.users.c.netid)).mappings().all()
        for r in rows:
            print(f"{r['netid']:<30} {r['role']:<8} {'disabled' if r['disabled_at'] else ''}".rstrip())
        return 0


def main(argv: Optional[Sequence[str]] = None) -> int:
    url = os.environ.get("DATABASE_URL")
    if not url:
        print("DATABASE_URL is required", file=sys.stderr)
        return 1
    return run(sys.argv[1:] if argv is None else argv, make_engine(url))


if __name__ == "__main__":
    raise SystemExit(main())
