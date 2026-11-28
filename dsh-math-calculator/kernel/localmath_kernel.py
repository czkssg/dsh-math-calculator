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

CONTRACT = "1.1"

SAFE_FUNCS = {
    "sin": None, "cos": None, "tan": None, "asin": None, "acos": None, "atan": None,
    "sinh": None, "cosh": None, "tanh": None, "exp": None, "log": None, "sqrt": None,
    "Abs": None, "floor": None, "ceiling": None, "factorial": None, "gamma": None,
    "Derivative": None,
}
SAFE_CONSTS = {"pi": None, "E": None, "I": None}

#: 能力表。params 里的 ? 表示可选；给 AI 看，也用于参数校验提示。
CAPABILITIES = {
    "integrate": {"domain": "calculus", "engine": "sympy", "params": ["expr", "var?", "from?", "to?"],
                  "desc": "符号积分；给 from/to 为定积分"},
    "differentiate": {"domain": "calculus", "engine": "sympy", "params": ["expr", "var?", "order?"],
                      "desc": "求导，order 为阶数"},
    "simplify": {"domain": "algebra", "engine": "sympy", "params": ["expr"], "desc": "化简"},
    "solve": {"domain": "equations", "engine": "sympy", "params": ["expr", "equation?", "var?"],
              "desc": "解方程，返回全部解"},
    "dsolve": {"domain": "equations", "engine": "sympy", "params": ["equation", "func?", "var?"],
               "desc": "常微分方程解析解，例如 equation:\"y' + y = 0\""},
    "series": {"domain": "calculus", "engine": "sympy", "params": ["expr", "var?", "at?", "order?"],
               "desc": "泰勒/洛朗展开"},
    "limit": {"domain": "calculus", "engine": "sympy", "params": ["expr", "var?", "to"],
              "desc": "极限，to 可为 0 / oo / -oo"},
    "linalg": {"domain": "linear_algebra", "engine": "numpy",
               "params": ["op", "matrix"], "desc": "op=inv/det/eig/svd/norm/rank"},
    "stats": {"domain": "statistics", "engine": "scipy",
              "params": ["op", "data?", "dataY?", "x?", "ci?"],
              "desc": "op=describe/ttest_1samp/ttest_ind/pearsonr/spearmanr/norm_cdf/norm_ppf"},
    "optimize": {"domain": "optimization", "engine": "scipy",
                 "params": ["expr", "vars", "initial?", "bounds?", "maximize?"],
                 "desc": "无约束/有界最优化，vars 是变量名列表，bounds 形如 [[lo,hi],...]"},
    "root_find": {"domain": "equations", "engine": "scipy",
                  "params": ["expr", "var?", "bracket"],
                  "desc": "区间求根（brentq），bracket 形如 [a,b]"},
    "number_theory": {"domain": "number_theory", "engine": "sympy",
                      "params": ["op", "n"], "desc": "op=factor/isprime/divisors/totient/nextprime"},
    "fft": {"domain": "signal", "engine": "numpy", "params": ["data", "inverse?"],
            "desc": "离散傅里叶变换；返回前 16 个非零分量"},
    "ode_num": {"domain": "differential_equations", "engine": "scipy",
                "params": ["system", "initial", "var?", "t0?", "t1?", "samples?"],
                "desc": "数值 ODE（solve_ivp RK45），system 形如 {\"y\": \"-k*y\"}"},
    "special": {"domain": "special_functions", "engine": "sympy/scipy",
                "params": ["op", "x", "n?", "y?"],
                "desc": "op=besselj/bessely/erf/erfc/gamma/beta/digamma；beta 需要 y"},
    "combinatorics": {"domain": "discrete_math", "engine": "sympy",
                      "params": ["op", "n", "k?"],
                      "desc": "op=nCr/nPr/factorial/stirling1/stirling2/catalan/partition/partitions"},
    "markov": {"domain": "stochastic_process", "engine": "numpy",
               "params": ["transition"], "desc": "马尔可夫链稳态分布，transition 为行随机矩阵"},
    "fractal": {"domain": "fractal_geometry", "engine": "numpy",
                "params": ["points", "sizes?"], "desc": "盒计数维数，points 为 [[x,y],...]"},
    "nonparam": {"domain": "statistics", "engine": "scipy",
                 "params": ["op", "data", "dataY?", "x?", "bandwidth?"],
                 "desc": "op=kde/mannwhitney/wilcoxon/kstest"},
    "sysid": {"domain": "system_identification", "engine": "numpy",
              "params": ["output", "input?", "order?"],
              "desc": "ARX 最小二乘辨识，返回 a/b 系数"},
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
            if not (len(node.id) == 1 and node.id.isalpha()):
                raise RpcError("UNKNOWN_IDENTIFIER", "未知标识符：" + node.id, "符号用单字母，或使用白名单函数")


def symbolize(expr: str, extra: dict | None = None):
    import sympy as sp

    # 撇号/等号切分后两侧常带空格；ast.parse 会把前导空格当缩进（IndentationError）。
    expr = str(expr).strip()
    check_safe(expr)
    local_dict = {name: getattr(sp, name) for name in SAFE_FUNCS if hasattr(sp, name)}
    local_dict.update({"pi": sp.pi, "E": sp.E, "I": sp.I})
    if extra:
        local_dict.update(extra)
    try:
        return sp.sympify(expr, locals=local_dict, evaluate=True)
    except Exception as exc:  # noqa: BLE001
        raise RpcError("PARSE_ERROR", "无法解析表达式：" + str(exc), "检查函数名与括号")


def result_value(value, precision="exact", engine="sympy", extra=None) -> dict:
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
    payload = {"value": text, "numeric": numeric, "precision": precision, "engine": engine}
    if extra:
        payload.update(extra)
    return payload


def parse_bound(value):
    import sympy as sp

    if isinstance(value, (int, float)):
        return sp.Integer(int(value)) if float(value).is_integer() else sp.Float(value)
    return symbolize(str(value))


def need(args: dict, key: str):
    if key not in args or args[key] in (None, ""):
        raise RpcError("ARITY_MISMATCH", "缺少参数 " + key, "传 {" + key + ": ...}")
    return args[key]


def need_number_list(value, key: str):
    if not isinstance(value, list) or len(value) == 0:
        raise RpcError("ARITY_MISMATCH", key + " 必须是非空数组", "例如 [1, 2, 3]")
    out = []
    for item in value:
        if isinstance(item, bool) or not isinstance(item, (int, float)):
            raise RpcError("ARITY_MISMATCH", key + " 里必须是数字", "去掉字符串或嵌套数组")
        out.append(float(item))
    return out


def need_matrix(value):
    if not isinstance(value, list) or not value:
        raise RpcError("ARITY_MISMATCH", "matrix 必须是二维数组", "例如 [[1,2],[3,4]]")
    rows = []
    width = None
    for row in value:
        if not isinstance(row, list) or not row:
            raise RpcError("ARITY_MISMATCH", "matrix 每行必须是非空数组", "")
        if width is None:
            width = len(row)
        elif len(row) != width:
            raise RpcError("ARITY_MISMATCH", "matrix 每行长度必须一致", "")
        rows.append([float(x) for x in row])
    return rows


# ── 符号类能力（sympy） ──────────────────────────────────────────

def cap_integrate(args):
    import sympy as sp

    expr = need(args, "expr")
    var = args.get("var") or "x"
    sym = sp.Symbol(var)
    parsed = symbolize(expr)
    lo, hi = args.get("from"), args.get("to")
    if lo is not None and hi is not None:
        out = sp.integrate(parsed, (sym, parse_bound(lo), parse_bound(hi)))
    else:
        out = sp.integrate(parsed, sym)
    return result_value(out)


def cap_differentiate(args):
    import sympy as sp

    parsed = symbolize(need(args, "expr"))
    sym = sp.Symbol(args.get("var") or "x")
    order = int(args.get("order") or 1)
    return result_value(sp.diff(parsed, sym, order))


def cap_simplify(args):
    import sympy as sp

    return result_value(sp.simplify(symbolize(need(args, "expr"))))


def cap_solve(args):
    import sympy as sp

    raw = need(args, "expr")
    sym = sp.Symbol(args.get("var") or "x")
    equation = args.get("equation")
    if equation:
        lhs, _, rhs = str(equation).partition("=")
        eq = sp.Eq(symbolize(lhs), symbolize(rhs) if rhs.strip() else sp.Integer(0))
    elif "=" in raw:
        lhs, _, rhs = raw.partition("=")
        eq = sp.Eq(symbolize(lhs), symbolize(rhs) if rhs.strip() else sp.Integer(0))
    else:
        eq = sp.Eq(symbolize(raw), sp.Integer(0))
    solutions = sp.solve(eq, sym)
    if not solutions:
        raise RpcError("DOMAIN_ERROR", "方程无解", "检查方程或定义域")
    return {"value": " ∨ ".join(str(s) for s in solutions), "numeric": None,
            "precision": "exact", "engine": "sympy", "count": len(solutions)}


def cap_dsolve(args):
    import re

    import sympy as sp

    equation = str(need(args, "equation"))
    var = sp.Symbol(args.get("var") or "x")
    fname = str(args.get("func") or "y")
    func = sp.Function(fname)
    # 把 y' / y'' 归一成 Derivative(y, x) —— 撇号不是合法 Python 表达式。
    equation = re.sub(re.escape(fname) + r"''", "Derivative({}, {}, 2)".format(fname, var), equation)
    equation = re.sub(re.escape(fname) + r"'", "Derivative({}, {})".format(fname, var), equation)
    lhs, _, rhs = equation.partition("=")
    extra = {fname: func(var), str(var): var}
    eq = sp.Eq(symbolize(lhs, extra), symbolize(rhs, extra) if rhs.strip() else sp.Integer(0))
    try:
        solution = sp.dsolve(eq, func(var))
    except Exception as exc:  # noqa: BLE001
        raise RpcError("DOMAIN_ERROR", "解析解求不出：" + str(exc), "改用 ode_num 求数值解")
    return {"value": str(solution), "numeric": None, "precision": "exact", "engine": "sympy"}


def cap_series(args):
    import sympy as sp

    parsed = symbolize(need(args, "expr"))
    sym = sp.Symbol(args.get("var") or "x")
    at = parse_bound(args.get("at") if args.get("at") is not None else 0)
    order = int(args.get("order") or 6)
    try:
        out = sp.series(parsed, sym, at, order)
    except Exception as exc:  # noqa: BLE001
        raise RpcError("DOMAIN_ERROR", "展开失败：" + str(exc), "换展开点或降低 order")
    return {"value": str(out), "numeric": None, "precision": "exact", "engine": "sympy"}


def cap_limit(args):
    import sympy as sp

    parsed = symbolize(need(args, "expr"))
    sym = sp.Symbol(args.get("var") or "x")
    target = args.get("to")
    if target is None:
        raise RpcError("ARITY_MISMATCH", "limit 需要 to", "例如 to: 0 或 to: \"oo\"")
    point = sp.oo if str(target) == "oo" else (-sp.oo if str(target) == "-oo" else parse_bound(target))
    try:
        out = sp.limit(parsed, sym, point)
    except Exception as exc:  # noqa: BLE001
        raise RpcError("DOMAIN_ERROR", "极限求不出：" + str(exc), "检查趋近方向")
    return result_value(out)


# ── 数值类能力（numpy / scipy） ──────────────────────────────────

def cap_linalg(args):
    import numpy as np

    op = (args.get("op") or "").lower()
    matrix = np.array(need_matrix(need(args, "matrix")), dtype=float)
    if op == "inv":
        try:
            out = np.linalg.inv(matrix)
        except np.linalg.LinAlgError:
            raise RpcError("DOMAIN_ERROR", "矩阵不可逆", "先用 det 看行列式是否接近 0")
        return {"value": np.array2string(out, precision=6), "numeric": None,
                "precision": "numeric", "engine": "numpy"}
    if op == "det":
        value = float(np.linalg.det(matrix))
        return {"value": str(value), "numeric": value, "precision": "numeric", "engine": "numpy"}
    if op == "eig":
        values = np.linalg.eigvals(matrix)
        real = [float(v.real) if abs(v.imag) < 1e-12 else complex(v) for v in values]
        text = ", ".join(str(v) for v in real)
        return {"value": text, "numeric": float(real[0]) if len(real) == 1 else None,
                "precision": "numeric", "engine": "numpy", "count": len(real)}
    if op == "svd":
        values = np.linalg.svd(matrix, compute_uv=False)
        return {"value": ", ".join(str(float(v)) for v in values), "numeric": float(values[0]),
                "precision": "numeric", "engine": "numpy"}
    if op == "norm":
        value = float(np.linalg.norm(matrix))
        return {"value": str(value), "numeric": value, "precision": "numeric", "engine": "numpy"}
    if op == "rank":
        value = int(np.linalg.matrix_rank(matrix))
        return {"value": str(value), "numeric": value, "precision": "exact", "engine": "numpy"}
    raise RpcError("NO_CAPABILITY", "未知 linalg op：" + op, "可用：inv/det/eig/svd/norm/rank")


def cap_stats(args):
    import numpy as np
    from scipy import stats as st

    op = (args.get("op") or "describe").lower()
    if op == "norm_cdf":
        x = float(need(args, "x"))
        value = float(st.norm.cdf(x))
        return {"value": str(value), "numeric": value, "precision": "numeric", "engine": "scipy"}
    if op == "norm_ppf":
        x = float(need(args, "x"))
        if not 0 < x < 1:
            raise RpcError("DOMAIN_ERROR", "norm_ppf 的 x 必须在 (0,1)", "例如 0.975")
        value = float(st.norm.ppf(x))
        return {"value": str(value), "numeric": value, "precision": "numeric", "engine": "scipy"}
    data = need_number_list(need(args, "data"), "data")
    arr = np.array(data, dtype=float)
    if op == "describe":
        result = {
            "n": int(arr.size), "mean": float(arr.mean()), "std": float(arr.std(ddof=1)) if arr.size > 1 else 0.0,
            "min": float(arr.min()), "max": float(arr.max()),
            "median": float(np.median(arr)),
        }
        text = "n={n} mean={mean:.6g} std={std:.6g} median={median:.6g} min={min:.6g} max={max:.6g}".format(**result)
        return {"value": text, "numeric": result["mean"], "precision": "numeric", "engine": "scipy", "stats": result}
    if op == "ttest_1samp":
        popmean = float(args.get("x") if args.get("x") is not None else 0.0)
        if arr.size < 2:
            raise RpcError("ARITY_MISMATCH", "ttest_1samp 至少 2 个样本", "")
        res = st.ttest_1samp(arr, popmean)
        return {"value": "t={:.6g} p={:.6g}".format(float(res.statistic), float(res.pvalue)),
                "numeric": float(res.pvalue), "precision": "numeric", "engine": "scipy"}
    if op == "ttest_ind":
        other = np.array(need_number_list(need(args, "dataY"), "dataY"), dtype=float)
        res = st.ttest_ind(arr, other, equal_var=False)
        return {"value": "t={:.6g} p={:.6g}".format(float(res.statistic), float(res.pvalue)),
                "numeric": float(res.pvalue), "precision": "numeric", "engine": "scipy"}
    if op in ("pearsonr", "spearmanr"):
        other = np.array(need_number_list(need(args, "dataY"), "dataY"), dtype=float)
        if arr.size != other.size:
            raise RpcError("ARITY_MISMATCH", "data 与 dataY 长度必须一致", "")
        res = (st.pearsonr if op == "pearsonr" else st.spearmanr)(arr, other)
        return {"value": "r={:.6g} p={:.6g}".format(float(res.statistic), float(res.pvalue)),
                "numeric": float(res.statistic), "precision": "numeric", "engine": "scipy"}
    raise RpcError("NO_CAPABILITY", "未知 stats op：" + op,
                   "可用：describe/ttest_1samp/ttest_ind/pearsonr/spearmanr/norm_cdf/norm_ppf")


def cap_optimize(args):
    import sympy as sp
    from scipy import optimize as opt

    expr = need(args, "expr")
    names = args.get("vars")
    if not isinstance(names, list) or not names:
        raise RpcError("ARITY_MISMATCH", "optimize 需要 vars（变量名数组）", '例如 vars: ["x","y"]')
    symbols = [sp.Symbol(str(n)) for n in names]
    parsed = symbolize(expr)
    f = sp.lambdify(symbols, parsed, "numpy")
    initial = args.get("initial")
    x0 = [float(v) for v in initial] if isinstance(initial, list) and len(initial) == len(symbols) else [1.0] * len(symbols)
    bounds = args.get("bounds")
    sign = -1.0 if args.get("maximize") else 1.0

    def objective(point):
        return sign * float(f(*point))

    try:
        res = opt.minimize(objective, x0, bounds=bounds)
    except Exception as exc:  # noqa: BLE001
        raise RpcError("DOMAIN_ERROR", "优化失败：" + str(exc), "检查初值与边界")
    if not res.success:
        raise RpcError("NO_CONVERGENCE", "迭代未收敛：" + str(res.message), "换初值或放宽边界")
    point = ", ".join("{}={:.6g}".format(str(n), float(v)) for n, v in zip(names, res.x))
    best = (-res.fun if args.get("maximize") else res.fun)
    return {"value": point + " → " + "{:.8g}".format(float(best)), "numeric": float(best),
            "precision": "numeric", "engine": "scipy"}


def cap_root_find(args):
    import sympy as sp
    from scipy import optimize as opt

    bracket = args.get("bracket")
    if not isinstance(bracket, list) or len(bracket) != 2:
        raise RpcError("ARITY_MISMATCH", "root_find 需要 bracket: [a,b]", "例如 [0, 2]")
    a, b = float(bracket[0]), float(bracket[1])
    sym = sp.Symbol(args.get("var") or "x")
    f = sp.lambdify(sym, symbolize(need(args, "expr")), "numpy")
    fa, fb = float(f(a)), float(f(b))
    if fa * fb > 0:
        raise RpcError("DOMAIN_ERROR", "区间两端同号，brentq 无法定界",
                       "换一个跨越根号的区间，例如 [-1, 1]")
    root = float(opt.brentq(lambda x: float(f(x)), a, b))
    return {"value": str(root), "numeric": root, "precision": "numeric", "engine": "scipy"}


def cap_number_theory(args):
    import sympy as sp

    op = (args.get("op") or "").lower()
    n = args.get("n")
    if isinstance(n, bool) or not isinstance(n, int):
        raise RpcError("ARITY_MISMATCH", "n 必须是整数", "例如 n: 360")
    if op == "factor":
        factors = sp.factorint(n)
        text = " × ".join("{}^{}".format(p, e) if e > 1 else str(p) for p, e in sorted(factors.items()))
        return {"value": str(n) + " = " + text, "numeric": None, "precision": "exact", "engine": "sympy"}
    if op == "isprime":
        return {"value": str(sp.isprime(n)), "numeric": 1.0 if sp.isprime(n) else 0.0,
                "precision": "exact", "engine": "sympy"}
    if op == "divisors":
        values = sp.divisors(n)
        return {"value": ", ".join(str(d) for d in values), "numeric": float(len(values)),
                "precision": "exact", "engine": "sympy", "count": len(values)}
    if op == "totient":
        value = int(sp.totient(n))
        return {"value": str(value), "numeric": float(value), "precision": "exact", "engine": "sympy"}
    if op == "nextprime":
        value = int(sp.nextprime(n))
        return {"value": str(value), "numeric": float(value), "precision": "exact", "engine": "sympy"}
    raise RpcError("NO_CAPABILITY", "未知 number_theory op：" + op,
                   "可用：factor/isprime/divisors/totient/nextprime")


def cap_fft(args):
    import numpy as np

    data = need_number_list(need(args, "data"), "data")
    spectrum = np.fft.ifft(np.array(data)) if args.get("inverse") else np.fft.fft(np.array(data))
    magnitudes = np.abs(spectrum)
    top = 16
    parts = [complex(v) for v in spectrum[:top]]
    text = ", ".join(("{:.6g}".format(v.real) if abs(v.imag) < 1e-12 else "{:.6g}{:+.6g}i".format(v.real, v.imag)) for v in parts)
    more = "" if len(data) <= top else " …（共 {} 点）".format(len(data))
    return {"value": text + more, "numeric": float(magnitudes.max()), "precision": "numeric",
            "engine": "numpy", "magnitudes": [float(m) for m in magnitudes]}


def cap_ode_num(args):
    import numpy as np
    from scipy.integrate import solve_ivp

    system = args.get("system")
    if not isinstance(system, dict) or not system:
        raise RpcError("ARITY_MISMATCH", "ode_num 需要 system 对象", '例如 {"y": "-k*y"}')
    initial = args.get("initial")
    if not isinstance(initial, dict):
        raise RpcError("ARITY_MISMATCH", "ode_num 需要 initial 对象", '例如 {"y": 1}')
    var = str(args.get("var") or "t")
    names = list(system.keys())
    exprs = [symbolize(str(system[name])) for name in names]
    sym = __import__("sympy").Symbol(var)
    subs = {name: __import__("sympy").Symbol(name) for name in names}
    funcs = [__import__("sympy").lambdify([sym] + [subs[n] for n in names], e, "numpy") for e in exprs]
    y0 = [float(initial.get(name, 0.0)) for name in names]
    t0 = float(args.get("t0") if args.get("t0") is not None else 0.0)
    t1 = float(args.get("t1") if args.get("t1") is not None else 1.0)
    samples = int(args.get("samples") or 21)

    def rhs(_t, y):
        return [float(f(_t, *y)) for f in funcs]

    try:
        sol = solve_ivp(rhs, (t0, t1), y0, t_eval=np.linspace(t0, t1, samples))
    except Exception as exc:  # noqa: BLE001
        raise RpcError("DOMAIN_ERROR", "数值积分失败：" + str(exc), "检查方程与初值")
    if not sol.success:
        raise RpcError("NO_CONVERGENCE", "求解器未收敛：" + str(sol.message), "换更短的区间")
    lines = []
    for idx in range(0, samples, max(1, samples // 5)):
        point = "{}={:.4g}".format(var, float(sol.t[idx]))
        values = " ".join("{}={:.6g}".format(n, float(sol.y[i][idx])) for i, n in enumerate(names))
        lines.append(point + " " + values)
    return {"value": " | ".join(lines), "numeric": float(sol.y[0][-1]), "precision": "numeric",
            "engine": "scipy"}


# ── 扩展能力（M5，零新依赖） ──────────────────────────────────

def cap_special(args):
    import sympy as sp

    op = (args.get("op") or "").lower()
    x = args.get("x")
    if x is None:
        raise RpcError("ARITY_MISMATCH", "special 需要 x", "例如 {op:'besselj', x:2.5, n:0}")
    xv = symbolize(str(x)) if isinstance(x, str) else sp.Float(float(x))
    if op == "besselj":
        out = sp.besselj(int(args.get("n") or 0), xv)
    elif op == "bessely":
        out = sp.bessely(int(args.get("n") or 0), xv)
    elif op == "erf":
        out = sp.erf(xv)
    elif op == "erfc":
        out = sp.erfc(xv)
    elif op == "gamma":
        out = sp.gamma(xv)
    elif op == "digamma":
        out = sp.digamma(xv)
    elif op == "beta":
        y = need(args, "y")
        out = sp.beta(xv, symbolize(str(y)) if isinstance(y, str) else sp.Float(float(y)))
    else:
        raise RpcError("NO_CAPABILITY", "未知 special op：" + op,
                       "可用：besselj/bessely/erf/erfc/gamma/digamma/beta")
    # 贝塞尔函数在 sympy 里返回未求值的符号对象，必须显式数值化。
    if op in ("besselj", "bessely"):
        out = sp.N(out, 20)
    return result_value(out)


def cap_combinatorics(args):
    import sympy as sp
    from sympy.functions.combinatorial.numbers import catalan, partition, stirling

    op = (args.get("op") or "").lower()
    n = args.get("n")
    k = args.get("k")
    if isinstance(n, bool) or not isinstance(n, int):
        raise RpcError("ARITY_MISMATCH", "combinatorics 需要整数 n", "例如 {op:'nCr', n:10, k:3}")
    if op == "ncr":
        if not isinstance(k, int):
            raise RpcError("ARITY_MISMATCH", "nCr 需要 k", "")
        out = sp.binomial(n, k)
    elif op == "npr":
        if not isinstance(k, int):
            raise RpcError("ARITY_MISMATCH", "nPr 需要 k", "")
        out = sp.factorial(n) / sp.factorial(n - k)
    elif op == "factorial":
        out = sp.factorial(n)
    elif op == "stirling1":
        out = stirling(n, int(k or 1), kind=1)
    elif op == "stirling2":
        out = stirling(n, int(k or 1), kind=2)
    elif op == "catalan":
        out = catalan(n)
    elif op == "partition":
        out = partition(n)
    elif op == "partitions":
        # 整数分拆 p(n)：自研 DP —— sympy 的 npartitions 已弃用（1.13 起）。
        table = [1] + [0] * n
        for part in range(1, n + 1):
            for total in range(part, n + 1):
                table[total] += table[total - part]
        out = sp.Integer(table[n])
    else:
        raise RpcError("NO_CAPABILITY", "未知 combinatorics op：" + op,
                       "可用：nCr/nPr/factorial/stirling1/stirling2/catalan/partition/partitions")
    return result_value(out)


def cap_markov(args):
    import numpy as np

    matrix = need_matrix(need(args, "transition"))
    if len(matrix) != len(matrix[0]):
        raise RpcError("ARITY_MISMATCH", "transition 必须是方阵", "每行长度要相等")
    p = np.array(matrix, dtype=float)
    if not np.allclose(p.sum(axis=1), 1.0, atol=1e-6):
        raise RpcError("DOMAIN_ERROR", "转移矩阵每行和必须为 1",
                       "行随机矩阵：每行概率加起来是 1；若给的是计数，先按行归一")
    n = p.shape[0]
    # 解 (P^T − I)π = 0，附加归一化约束
    a = np.vstack([p.T - np.eye(n), np.ones((1, n))])
    b = np.zeros(n + 1)
    b[-1] = 1.0
    pi, *_ = np.linalg.lstsq(a, b, rcond=None)
    pi = np.clip(pi, 0.0, None)
    if pi.sum() <= 0:
        raise RpcError("DOMAIN_ERROR", "稳态分布求解失败", "检查矩阵是否不可约")
    pi = pi / pi.sum()
    return {"value": ", ".join("{:.6g}".format(float(v)) for v in pi),
            "numeric": float(pi.max()), "precision": "numeric", "engine": "numpy",
            "distribution": [float(v) for v in pi]}


def cap_fractal(args):
    import numpy as np

    points = args.get("points")
    if not isinstance(points, list) or len(points) < 4:
        raise RpcError("ARITY_MISMATCH", "fractal 需要 points（至少 4 个点）", "[[x,y],...]")
    arr = np.array(points, dtype=float)
    if arr.ndim != 2 or arr.shape[1] < 2:
        raise RpcError("ARITY_MISMATCH", "points 必须是 [[x,y],...]", "")
    sizes = args.get("sizes") or [0.5, 0.25, 0.125, 0.0625, 0.03125]
    if not isinstance(sizes, list) or len(sizes) < 2:
        raise RpcError("ARITY_MISMATCH", "sizes 至少 2 个盒子边长", "")
    counts = []
    for size in sizes:
        step = float(size)
        if step <= 0:
            raise RpcError("DOMAIN_ERROR", "盒子边长必须为正", "")
        keys = {(int(np.floor(x / step)), int(np.floor(y / step))) for x, y in arr[:, :2]}
        counts.append(len(keys))
    usable = [(np.log(1.0 / float(s)), np.log(c)) for s, c in zip(sizes, counts) if c > 0]
    if len(usable) < 2:
        raise RpcError("DOMAIN_ERROR", "有效盒子层级不足，无法拟合", "换更小的 sizes")
    slope = float(np.polyfit([u[0] for u in usable], [u[1] for u in usable], 1)[0])
    return {"value": "盒计数维数 ≈ {:.4f}（{} 层：{}）".format(
                slope, len(usable), ", ".join(str(c) for c in counts)),
            "numeric": slope, "precision": "numeric", "engine": "numpy"}


def cap_nonparam(args):
    import numpy as np
    from scipy import stats as st

    op = (args.get("op") or "").lower()
    data = np.array(need_number_list(need(args, "data"), "data"), dtype=float)
    if op == "kde":
        x = float(need(args, "x"))
        bw = args.get("bandwidth")
        kde = st.gaussian_kde(data, bw_method=float(bw) if bw is not None else None)
        # gaussian_kde 对单点返回 shape (1,) 的数组，直接 float() 会报「0-dimensional」。
        value = float(np.asarray(kde(x)).reshape(-1)[0])
        return {"value": "KDE({}) = {:.6g}".format(x, value), "numeric": value,
                "precision": "numeric", "engine": "scipy"}
    if op == "mannwhitney":
        other = np.array(need_number_list(need(args, "dataY"), "dataY"), dtype=float)
        res = st.mannwhitneyu(data, other, alternative="two-sided")
        return {"value": "U={:.6g} p={:.6g}".format(float(res.statistic), float(res.pvalue)),
                "numeric": float(res.pvalue), "precision": "numeric", "engine": "scipy"}
    if op == "wilcoxon":
        res = st.wilcoxon(data)
        return {"value": "W={:.6g} p={:.6g}".format(float(res.statistic), float(res.pvalue)),
                "numeric": float(res.pvalue), "precision": "numeric", "engine": "scipy"}
    if op == "kstest":
        res = st.kstest(data, "norm")
        return {"value": "D={:.6g} p={:.6g}".format(float(res.statistic), float(res.pvalue)),
                "numeric": float(res.pvalue), "precision": "numeric", "engine": "scipy"}
    raise RpcError("NO_CAPABILITY", "未知 nonparam op：" + op,
                   "可用：kde/mannwhitney/wilcoxon/kstest")


def cap_sysid(args):
    import numpy as np

    y = np.array(need_number_list(need(args, "output"), "output"), dtype=float)
    u_raw = args.get("input")
    u = np.array(need_number_list(u_raw, "input"), dtype=float) if u_raw is not None else None
    order = int(args.get("order") or 2)
    if order < 1:
        raise RpcError("ARITY_MISMATCH", "order 至少 1", "")
    if u is not None and len(u) != len(y):
        raise RpcError("ARITY_MISMATCH", "input 与 output 长度必须一致", "")
    lag = max(order, order if u is not None else 0)
    if len(y) <= lag + 1:
        raise RpcError("ARITY_MISMATCH", "样本太少，至少 order+2 个点", "加长序列或降低 order")
    rows, targets = [], []
    for t in range(lag, len(y)):
        row = [y[t - i] for i in range(1, order + 1)]
        if u is not None:
            row += [u[t - j] for j in range(0, order)]
        rows.append(row)
        targets.append(y[t])
    a_mat = np.array(rows, dtype=float)
    b_vec = np.array(targets, dtype=float)
    coef, *_ = np.linalg.lstsq(a_mat, b_vec, rcond=None)
    a_coef = coef[:order]
    resid = b_vec - a_mat @ coef
    r2 = 1.0 - float(resid.var() / b_vec.var()) if b_vec.var() > 0 else 1.0
    parts = ["a: " + ", ".join("{:.6g}".format(float(v)) for v in a_coef)]
    if u is not None:
        parts.append("b: " + ", ".join("{:.6g}".format(float(v)) for v in coef[order:]))
    return {"value": "ARX(order={}) ".format(order) + "；".join(parts) + "；R²={:.6g}".format(r2),
            "numeric": r2, "precision": "numeric", "engine": "numpy",
            "coefficients": {"a": [float(v) for v in a_coef],
                             "b": [float(v) for v in coef[order:]] if u is not None else []}}


HANDLERS = {
    "integrate": cap_integrate,
    "differentiate": cap_differentiate,
    "simplify": cap_simplify,
    "solve": cap_solve,
    "dsolve": cap_dsolve,
    "series": cap_series,
    "limit": cap_limit,
    "linalg": cap_linalg,
    "stats": cap_stats,
    "optimize": cap_optimize,
    "root_find": cap_root_find,
    "number_theory": cap_number_theory,
    "fft": cap_fft,
    "ode_num": cap_ode_num,
    "special": cap_special,
    "combinatorics": cap_combinatorics,
    "markov": cap_markov,
    "fractal": cap_fractal,
    "nonparam": cap_nonparam,
    "sysid": cap_sysid,
}


def call(capability: str, args: dict) -> dict:
    handler = HANDLERS.get(capability)
    if handler is None:
        raise RpcError("NO_CAPABILITY", "未知能力：" + capability, "可用：" + ", ".join(HANDLERS))
    return handler(args or {})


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
