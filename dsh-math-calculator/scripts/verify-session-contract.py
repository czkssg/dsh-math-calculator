#!/usr/bin/env python3
r"""全量会话契约校验（注入红线 M12）。

背景：插件的主动提醒曾在 `agent/pre-step` 里手写消息对象
（`{ role: 'system', source: { kind: 'system' } }`），宿主持久化成
`user/message` 事件时按 role 硬校验失败，导致 **整份会话打不开**，
且提示语里看不出是插件干的（2026-12-01，277 个日志里 5 个坏）。

这个脚本按宿主五类消息契约逐条校验所有会话，任何时刻都能回答
「现在还有没有会话是坏的」。改动注入路径后必须跑一次。

契约（校验顺序 id -> role -> source.kind）：
  system/message    role=system    且 source.kind='system-prompt'
  developer/message role=developer
  user/message      role=user      且 source.kind 为非空字符串
  assistant/message role=assistant 且 source.kind='model'
  tool/result       role=tool      且 source.callId（或 message.toolCallId）

用法：
  python scripts/verify-session-contract.py            # 扫 ~/.dsh
  python scripts/verify-session-contract.py --root D:\x --verbose

退出码：0 全部通过；1 有违规或解压失败。
依赖：pip install zstandard
"""
from __future__ import annotations

import argparse
import glob
import json
import os
import sys

sys.stdout.reconfigure(encoding="utf-8")

try:
    import zstandard as zstd
except ImportError:  # pragma: no cover
    print("缺少依赖：pip install zstandard", file=sys.stderr)
    raise SystemExit(2)

MSG_TYPES = {"user/message", "assistant/message", "system/message", "developer/message", "tool/result"}


def check(t: str, m: dict) -> str | None:
    """返回违规原因；通过返回 None。"""
    role = m.get("role")
    src = m.get("source") or {}
    kind = src.get("kind") if isinstance(src, dict) else None
    if t == "user/message":
        if role != "user":
            return "role=" + repr(role) + " 应为 user"
        if not isinstance(kind, str) or kind == "":
            return "source.kind 为空（user/message 要求非空字符串）"
    elif t == "assistant/message":
        if role != "assistant":
            return "role=" + repr(role) + " 应为 assistant"
        if kind != "model":
            return "source.kind=" + repr(kind) + " 应为 model"
    elif t == "tool/result":
        if role != "tool":
            return "role=" + repr(role) + " 应为 tool"
        if not (src.get("callId") or m.get("toolCallId")):
            return "缺 callId"
    elif t == "system/message":
        if role != "system":
            return "role=" + repr(role) + " 应为 system"
        if kind != "system-prompt":
            return "source.kind=" + repr(kind) + " 应为 system-prompt"
    elif t == "developer/message":
        if role != "developer":
            return "role=" + repr(role) + " 应为 developer"
    return None


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--root", default=os.path.join(os.path.expanduser("~"), ".dsh"))
    ap.add_argument("--verbose", action="store_true")
    args = ap.parse_args()

    files = sorted(
        p
        for p in glob.glob(os.path.join(args.root, "**", "session.v4.jsonl.zstd"), recursive=True)
        if ".bak-" not in p
    )
    print("会话文件：" + str(len(files)) + "（root=" + args.root + "）")
    if not files:
        return 1

    dctx = zstd.ZstdDecompressor()
    stats = {t: 0 for t in MSG_TYPES}
    viol: dict[str, list] = {}
    unread: list[tuple[str, str]] = []
    plug = 0
    total = 0

    for p in files:
        sid = os.path.basename(os.path.dirname(p))
        try:
            with open(p, "rb") as fh:
                txt = dctx.stream_reader(fh, read_across_frames=True).read().decode("utf-8", "replace")
        except Exception as ex:  # noqa: BLE001
            unread.append((sid, str(ex)[:70]))
            continue
        for ln in txt.split("\n"):
            if not ln.strip():
                continue
            try:
                e = json.loads(ln)
            except Exception:  # noqa: BLE001
                continue
            t = e.get("type")
            if t not in MSG_TYPES:
                continue
            stats[t] += 1
            total += 1
            d = e.get("data") or {}
            m = d.get("message") if isinstance(d.get("message"), dict) else d
            if not isinstance(m, dict):
                continue
            s = m.get("source") or {}
            if isinstance(s, dict) and isinstance(s.get("kind"), str) and s["kind"].startswith("dsh-math-calculator"):
                plug += 1
            why = check(t, m)
            if why:
                viol.setdefault(sid, []).append((e.get("seq"), t, why))

    print("消息总数：" + str(total) + " " + json.dumps(stats, ensure_ascii=False))
    print("本插件注入记录：" + str(plug))
    if unread:
        print("解压失败：" + str(len(unread)))
        for u in unread[:20]:
            print("   " + u[0] + " :: " + u[1])
    print("违规会话：" + str(len(viol)) + "，违规条数：" + str(sum(len(v) for v in viol.values())))
    for sid, vs in list(viol.items())[:20]:
        print("   " + sid + " x" + str(len(vs)))
        for v in vs[:5 if not args.verbose else len(vs)]:
            print("      seq=" + str(v[0]) + " " + v[1] + " :: " + v[2])
    ok = not viol and not unread
    print("RESULT: " + ("ALL SESSIONS OK" if ok else "FAILED"))
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
