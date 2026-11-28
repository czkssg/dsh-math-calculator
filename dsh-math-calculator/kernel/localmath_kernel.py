#!/usr/bin/env python3
"""LocalMath 内核：JSON-RPC over stdio（NDJSON）。

单一职责：接收 {capability, args}，调用对应引擎，返回统一 Result。
不感知 AI、不碰协议细节、不做路由。

安全：表达式先过 AST 白名单（只允许数字/符号/白名单函数），
不用裸 sympify —— 那等于 eval。
"""
import ast
import json
import sys
import traceback

# Windows 下 stdout/stderr 默认是 cp936，会让 JSON 里的中文变乱码。
for _stream in (sys.stdin, sys.stdout, sys.stderr):
    if hasattr(_stream, "reconfigure"):
        _stream.reconfigure(encoding="utf-8")

CONTRACT = "1.0"

SAFE_FUNCS = {
    "sin": None, "cos": None, "tan": None, "asin": None, "acos": None, "atan": None,
    "sinh": None, "cosh": None, "tanh": None, "exp": None, "log": None, "sqrt": None,
    "Abs": None, "floor": None, "ceiling": None, "factorial": None, "gamma": None,
}
SAFE_CONSTS = {"pi": None, "E": None, "I": None}

CAPABILITIES = {
    "integrate": {"domain": "calculus", "engine": "sympy", "tier": 2},
    "differentiate": {"domain": "calculus", "engine": "sympy", "tier": 2},
    "simplify": {"domain": "algebra", "engine": "sympy", "tier": 2},
    "solve": {"domain": "equations", "engine": "sympy", "tier": 2},
}


class RpcError(Exception):
    def __init__(self, code, message, hint="", retry="after_fix"):
        super().__init__(message)
        self.code = code
        self.message = message
        self.hint = hint
        self.retry = retry


def check_safe(expr: str) -> None:
    """AST 白名单：拒绝属性访问、下标、推导式、赋值等。"""
    try:
        tree = ast.parse(expr, mode="eval")
    except SyntaxError as exc:
        raise RpcError("PARSE_ERROR", "表达式语法错误：" + str(exc), "检查括号与运算符")
    for node in ast.walk(tree):
        if isinstance(node, (ast.Attribute, ast.Subscript, ast.Lambda, ast.Dict, ast.Set)):
            raise RpcError("UNSAFE_EXPRESSION", "表达式含不允许的语法", "只用数字、符号与白名单函数")
        if isinstance(node, ast.Call):
            if not isinstance(node.func, ast.Name) or node.func.id not in SAFE_FUNCS:
                raise RpcError("UNSAFE_EXPRESSION", "调用了非白名单函数", "允许：" + ", ".join(sorted(SAFE_FUNCS)))
        if isinstance(node, ast.Name):
            if node.id in SAFE_FUNCS or node.id in SAFE_CONSTS:
                continue
            # 单字母符号放行；其它标识符一律拒绝，避免 __import__ 之类
            if not (len(node.id) == 1 and node.id.isalpha()):
                raise RpcError("UNKNOWN_IDENTIFIER", "未知标识符：" + node.id, "符号用单字母，或使用白名单函数")


def symbolize(expr: str):
    import sympy as sp

    check_safe(expr)
    local_dict = {name: getattr(sp, name) for name in SAFE_FUNCS if hasattr(sp, name)}
    local_dict.update({"pi": sp.pi, "E": sp.E, "I": sp.I})
    try:
        return sp.sympify(expr, locals=local_dict, evaluate=True)
    except Exception as exc:  # noqa: BLE001
        raise RpcError("PARSE_ERROR", "无法解析表达式：" + str(exc), "检查函数名与括号")


def result_value(value) -> dict:
    """统一 Result：value 是人类可读字符串，numeric 是有限数值（可为空）。"""
    import sympy as sp

    text = str(value)
    numeric = None
    try:
        approx = float(sp.N(value, 30))
        if approx == approx and abs(approx) != float("inf"):
            numeric = approx
    except Exception:  # noqa: BLE001
        pass
    return {"value": text, "numeric": numeric, "precision": "exact", "engine": "sympy"}


def call(capability: str, args: dict) -> dict:
    import sympy as sp

    if capability not in CAPABILITIES:
        raise RpcError("NO_CAPABILITY", "未知能力：" + capability, "可用：" + ", ".join(CAPABILITIES))

    expr = args.get("expr")
    if not isinstance(expr, str) or not expr.strip():
        raise RpcError("PARSE_ERROR", "缺少 expr", "例如 {\"expr\": \"sin(x)\"}")

    var_name = args.get("var") or "x"
    if not (isinstance(var_name, str) and len(var_name) == 1 and var_name.isalpha()):
        raise RpcError("PARSE_ERROR", "var 必须是单个字母", "")
    sym = sp.Symbol(var_name)

    parsed = symbolize(expr)
    if capability == "integrate":
        lo, hi = args.get("from"), args.get("to")
        if lo is not None and hi is not None:
            out = sp.integrate(parsed, (sym, parse_bound(lo), parse_bound(hi)))
        else:
            out = sp.integrate(parsed, sym)
    elif capability == "differentiate":
        order = int(args.get("order") or 1)
        out = sp.diff(parsed, sym, order)
    elif capability == "simplify":
        out = sp.simplify(parsed)
    else:  # solve
        eq = args.get("equation") or (expr + "=0")
        lhs, _, rhs = eq.partition("=")
        equation = sp.Eq(symbolize(lhs), symbolize(rhs) if rhs.strip() else sp.Integer(0))
        solutions = sp.solve(equation, sym)
        if not solutions:
            raise RpcError("DOMAIN_ERROR", "方程无解", "检查方程或定义域")
        return {"value": " ∨ ".join(str(s) for s in solutions),
                "numeric": None, "precision": "exact", "engine": "sympy"}
    return result_value(out)


def parse_bound(value):
    import sympy as sp

    if isinstance(value, (int, float)):
        return sp.Integer(int(value)) if float(value).is_integer() else sp.Float(value)
    return symbolize(str(value))


def handle(request: dict) -> dict:
    method = request.get("method")
    params = request.get("params") or {}
    if method == "kernel.health":
        return {"ok": True, "python": sys.version.split()[0], "contract": CONTRACT}
    if method == "kernel.capabilities":
        return {"contract": CONTRACT, "capabilities": CAPABILITIES}
    if method == "kernel.shutdown":
        return {"ok": True, "shutdown": True}
    if method == "kernel.call":
        return call(params.get("capability", ""), params.get("args") or {})
    raise RpcError("METHOD_NOT_FOUND", "未知方法：" + str(method), "")


def main() -> None:
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        request_id = None
        try:
            request = json.loads(line)
            request_id = request.get("id")
            payload = {"jsonrpc": "2.0", "id": request_id, "result": handle(request)}
        except RpcError as exc:
            payload = {"jsonrpc": "2.0", "id": request_id,
                       "error": {"code": exc.code, "message": exc.message, "hint": exc.hint, "retry": exc.retry}}
        except Exception as exc:  # noqa: BLE001
            payload = {"jsonrpc": "2.0", "id": request_id,
                       "error": {"code": "INTERNAL_ERROR", "message": str(exc),
                                 "hint": traceback.format_exc()[-300:], "retry": "yes"}}
        sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
        sys.stdout.flush()
        if isinstance(payload.get("result"), dict) and payload["result"].get("shutdown"):
            break


if __name__ == "__main__":
    main()
