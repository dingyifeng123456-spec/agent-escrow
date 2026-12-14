#!/usr/bin/env python3
"""Pack contracts/delivery_escrow.py for Clarke deployment.

Clarke rejects contract code above roughly 36 KB as oversized
transaction data, and the full source is ~583 KB. The Clarke build
therefore: strips comments/docstrings, stubs a few non-core views
(recommendations, price guidance, statement export, deadline
reminders, saved searches, follows, templates, tags, reviews --
they return empty results on Clarke; the full build runs on
Studio Next), minifies identifiers, and ships a small loader that
bz2-decompresses a base85 payload and execs it. Regenerate with:
  python3 scripts/pack-clarke.py
The loader header records the sha256 of the minified source.
"""
import ast, base64, builtins, bz2, hashlib, io, keyword, pathlib, textwrap, tokenize

ROOT = pathlib.Path(__file__).resolve().parent.parent
STUBS = {'get_deadline_reminders','get_recommended_deals','get_price_guidance',
 'get_user_statement','save_search','get_saved_searches','delete_saved_search',
 'follow_seller','unfollow_seller','get_followed_sellers','get_deal_template',
 'set_deal_tags','get_seller_reviews','leave_review','_saved_search_record'}

def stripped(src):
    depends = src.splitlines(True)[0]
    tree = ast.parse(src)
    drop = set()
    for node in ast.walk(tree):
        if isinstance(node, (ast.Module, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
            if node.body and isinstance(node.body[0], ast.Expr) and isinstance(node.body[0].value, ast.Constant) and isinstance(node.body[0].value.value, str):
                drop.update(range(node.body[0].lineno - 1, node.body[0].end_lineno))
    kept = "".join(l for i, l in enumerate(src.splitlines(True)) if i not in drop)
    toks = [t for t in tokenize.generate_tokens(io.StringIO(kept).readline) if t.type != tokenize.COMMENT]
    out = tokenize.untokenize(toks)
    if not out.startswith("# {"):
        out = depends + out
    return "\n".join(l.rstrip() for l in out.splitlines() if l.strip()) + "\n"

def stubbed(src):
    tree = ast.parse(src)
    for cls in [n for n in ast.walk(tree) if isinstance(n, ast.ClassDef)]:
        for n in cls.body:
            if isinstance(n, ast.FunctionDef) and n.name in STUBS:
                ret = ast.unparse(n.returns) if n.returns else ''
                n.body = [ast.Return(value=ast.Constant(value='{}'))] if ret == 'str' else [ast.Pass()]
    ast.fix_missing_locations(tree)
    return ast.unparse(tree)

def minified(s):
    tree = ast.parse(s)
    keep=set(dir(builtins))|set(keyword.kwlist)|{'gl','Address','u256','TreeMap','DynArray','allow_storage'}
    # imports and class names and public methods
    for n in ast.walk(tree):
        if isinstance(n,(ast.Import,ast.ImportFrom)):
            for a in n.names: keep.add(a.asname or a.name.split('.')[0])
        if isinstance(n,ast.ClassDef): keep.add(n.name)
        if isinstance(n,(ast.FunctionDef,ast.AsyncFunctionDef)):
            dec=ast.unparse(n.decorator_list[0]) if n.decorator_list else ''
            if 'public' in dec or n.name.startswith('__'): keep.add(n.name)
    # attribute names keep (storage / external)
    for n in ast.walk(tree):
        if isinstance(n,ast.keyword) and n.arg: keep.add(n.arg)
    # collect candidates: private funcs, args, local assign targets, for targets, with, except, comprehension
    cand={}
    def add(name):
        if name not in keep and len(name)>2 and name not in ('self','cls'):
            cand[name]=cand.get(name,0)+1
    for n in ast.walk(tree):
        if isinstance(n,(ast.FunctionDef,ast.AsyncFunctionDef)):
            add(n.name)
            for a in n.args.args+n.args.kwonlyargs: add(a.arg)
            if n.args.vararg: add(n.args.vararg.arg)
            if n.args.kwarg: add(n.args.kwarg.arg)
        elif isinstance(n,ast.Name) and isinstance(n.ctx,ast.Store): add(n.id)
        elif isinstance(n,ast.ExceptHandler) and n.name: add(n.name)
    # exclude names also used as attribute or keyword? keyword handled; attribute separate namespace ok
    # exclude globals assigned at module level used elsewhere? renaming consistent everywhere fine unless imported by name externally (private helpers only)
    chars='abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'
    def short(i):
        out=''
        while True:
            out=chars[i%52]+out; i=i//52-1
            if i<0: return out
    attr_names=set()
    for n in ast.walk(tree):
        if isinstance(n,ast.FunctionDef) and n.name.startswith('_'): attr_names.add(n.name)
    rename={}
    used=set(keep)|set(cand)
    j=0
    for name in sorted(cand,key=lambda x:-cand[x]*len(x)):
        while short(j) in used or short(j) in keyword.kwlist: j+=1
        sn=short(j); j+=1; used.add(sn)
        if len(sn)<len(name): rename[name]=sn
    class T(ast.NodeTransformer):
        def visit_Name(self,n):
            if n.id in rename: n.id=rename[n.id]
            return n
        def visit_arg(self,n):
            n.annotation=None
            if n.arg in rename: n.arg=rename[n.arg]
            return n
        def visit_FunctionDef(self,n):
            if n.name in rename: n.name=rename[n.name]
            n.returns=None
            self.generic_visit(n); return n
        visit_AsyncFunctionDef=visit_FunctionDef
        def visit_Attribute(self,n):
            if n.attr in attr_names and n.attr in rename: n.attr=rename[n.attr]
            self.generic_visit(n); return n
        def visit_keyword(self,n):
            if n.arg in rename: n.arg=rename[n.arg]
            self.generic_visit(n); return n
        def visit_ExceptHandler(self,n):
            if n.name in rename: n.name=rename[n.name]
            self.generic_visit(n); return n
        def visit_AnnAssign(self,n):
            # keep class-level storage declarations (no value); drop annotation if value
            if n.value is not None:
                node=ast.Assign(targets=[n.target],value=n.value)
                return self.generic_visit(node)
            self.generic_visit(n); return n
        def visit_Global(self,n):
            n.names=[rename.get(x,x) for x in n.names]; return n
        def visit_Nonlocal(self,n):
            n.names=[rename.get(x,x) for x in n.names]; return n
    tree=T().visit(tree); ast.fix_missing_locations(tree)
    out=ast.unparse(tree)
    print('renamed',len(rename),'unparse',len(out))
    for name,c in [('bz2',bz2.compress(out.encode(),9))]:
     print(name,len(c),len(base64.b85encode(c)))
    return out

def main():
    src = (ROOT / "contracts/delivery_escrow.py").read_text()
    depends = src.splitlines(True)[0]
    mini = minified(stubbed(stripped(src)))
    ast.parse(mini)
    payload = base64.b85encode(bz2.compress(mini.encode(), 9)).decode()
    loader = depends + (
        "# Clarke loader: payload is bz2+base85 of the minified contract\n"
        "# source (see scripts/pack-clarke.py; sha256 "
        + hashlib.sha256(mini.encode()).hexdigest() + ").\n"
        "import bz2,base64\n"
        "exec(bz2.decompress(base64.b85decode(\n"
        + "\n".join(repr(c) for c in textwrap.wrap(payload, 100))
        + "\n)))\n"
    )
    out = ROOT / "contracts/delivery_escrow_clarke.py"
    out.write_text(loader)
    print(f"minified {len(mini)} chars sha256 {hashlib.sha256(mini.encode()).hexdigest()}")
    print(f"packed {len(loader)} chars -> {out.relative_to(ROOT)}")

if __name__ == "__main__":
    main()
