/**
 * Search, sort and pages for any list table. Wrap an ordinary table:
 *
 *   <SmartTable id="guests" placeholder="Search guests">
 *     <table className="data-table">…<thead>…</thead><tbody>{rows.map(…)}</tbody></table>
 *   </SmartTable>
 *
 * Each row (or Fragment of rows) in the tbody is one item. Search matches the
 * text in the row; clicking a column title sorts by it (again: reverse, a
 * third time: back to the original order). A cell can give its own sort value
 * with data-sort (e.g. an ISO date); th data-nosort switches sorting off for a
 * column. Tools only appear when the list is long enough to need them. The
 * rows-per-page choice is remembered on this device.
 */
import { Children, Fragment, cloneElement, isValidElement, useEffect, useMemo, useState, type ReactElement, type ReactNode } from "react";
import { ArrowDown, ArrowUp, ArrowUpDown, ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight, Search, X } from "lucide-react";

const PER_PAGE = [10, 25, 50, 100];
const SEARCH_FROM = 8;

type El = ReactElement<any>;
const el = (n: ReactNode): n is El => isValidElement(n);

/** Visible text of a React tree (host elements and text only). */
export function textOf(n: ReactNode): string {
  if (n == null || typeof n === "boolean") return "";
  if (typeof n === "string" || typeof n === "number") return String(n);
  if (Array.isArray(n)) return n.map(textOf).join(" ");
  if (el(n)) {
    const p = (n.props ?? {}) as any;
    if (p["data-search"] != null) return String(p["data-search"]);
    const field = (n.type === "input" || n.type === "select") && (typeof p.value === "string" || typeof p.value === "number") ? String(p.value) : "";
    return `${textOf(p.children)} ${field}`;
  }
  return "";
}

/** The cells of one item (first row when it's a Fragment of rows). */
function cellsOf(item: El): El[] {
  const row = typeof item.type === "string" ? item : Children.toArray(item.props.children).find((c) => el(c) && (c as El).type === "tr") as El | undefined;
  return row ? (Children.toArray(row.props.children).filter(el) as El[]) : [];
}

function sortValue(cell: El | undefined): string | number {
  if (!cell) return "";
  const v = cell.props?.["data-sort"];
  if (v != null) return typeof v === "number" ? v : String(v);
  const t = textOf(cell.props.children).replace(/\s+/g, " ").trim();
  const d = dateValue(t);
  if (d != null) return d;
  // "$1,234.50", "(12.00)", "85%" → numbers when the whole value is numeric.
  const m = t.match(/^\(?-?\$?\s?[\d,]+(\.\d+)?\)?%?$/);
  if (m) { const n = Number(t.replace(/[$,%()\s]/g, "")); if (Number.isFinite(n)) return /^\(.*\)$/.test(t) || t.startsWith("-") ? -Math.abs(n) : n; }
  return t.toLowerCase();
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
/** "9/27/2026", "2026-09-27", "Sep 27, 2026", "Sun, Sep 27", "Sep 27, 1:10 AM" → a sortable number. */
function dateValue(t: string): number | null {
  let m = t.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!);
  m = t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
  if (m) return Date.UTC(+m[3]! < 100 ? 2000 + +m[3]! : +m[3]!, +m[1]! - 1, +m[2]!);
  m = t.match(/^(?:[A-Za-z]{3,9},?\s+)?([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2})(?:,?\s+(\d{4}))?(?:,?\s+(\d{1,2}):(\d{2})\s*([AP]M))?/i);
  const mon = m ? MONTHS.indexOf(m[1]!.toLowerCase()) : -1;
  if (!m || mon < 0) return null;
  const hour = m[4] ? (+m[4] % 12) + (/p/i.test(m[6]!) ? 12 : 0) : 0;
  return Date.UTC(m[3] ? +m[3] : new Date().getFullYear(), mon, +m[2]!, hour, m[5] ? +m[5] : 0);
}

function remembered(id: string | undefined, fallback: number) {
  if (!id) return fallback;
  try {
    const raw = localStorage.getItem(`onepms.per.${id}`);
    const v = raw == null ? NaN : Number(raw);
    return PER_PAGE.includes(v) || v === 0 ? v : fallback;
  } catch { return fallback; }
}

export function SmartTable({ id, children, placeholder = "Search", perPage = 25, searchable = true, sorting = true, actions, className = "" }: {
  id?: string; children: ReactElement; placeholder?: string; perPage?: number; searchable?: boolean;
  /** Off when the page sorts the list itself. */
  sorting?: boolean;
  /** Extra buttons or filters shown next to the search box. */
  actions?: ReactNode; className?: string;
}) {
  const table = children as El;
  const parts = Children.toArray(table.props.children).filter(el) as El[];
  const thead = parts.find((p) => p.type === "thead");
  const tbody = parts.find((p) => p.type === "tbody");
  const items = useMemo(() => (tbody ? (Children.toArray(tbody.props.children).filter(el) as El[]) : []), [tbody]);

  const [q, setQ] = useState("");
  const [sort, setSort] = useState<{ col: number; dir: 1 | -1 } | null>(null);
  const [per, setPerState] = useState(() => remembered(id, perPage));
  const [page, setPage] = useState(0);
  const setPer = (n: number) => { setPerState(n); setPage(0); try { if (id) localStorage.setItem(`onepms.per.${id}`, String(n)); } catch { /* private mode */ } };

  const headRows = thead ? (Children.toArray(thead.props.children).filter(el) as El[]) : [];
  // Rows drawn by their own components can't be read here: then only pages are offered.
  const plain = items.every((i) => i.type === "tr" || i.type === Fragment);
  const sortable = sorting && plain && headRows.length === 1;
  const ths = sortable ? (Children.toArray(headRows[0]!.props.children).filter(el) as El[]) : [];

  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = useMemo(() => {
    let list = items.map((item, i) => ({ item, i }));
    if (terms.length) list = list.filter(({ item }) => { const t = textOf(item).toLowerCase(); return terms.every((w) => t.includes(w)); });
    if (sort) {
      list = [...list].sort((a, b) => {
        const x = sortValue(cellsOf(a.item)[sort.col]), y = sortValue(cellsOf(b.item)[sort.col]);
        if (x === y) return a.i - b.i;
        if (x === "") return 1; if (y === "") return -1; // blanks last
        return (typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true })) * sort.dir;
      });
    }
    return list.map((x) => x.item);
  }, [items, q, sort]); // eslint-disable-line react-hooks/exhaustive-deps

  const size = per === 0 ? Math.max(shown.length, 1) : per;
  const pages = Math.max(1, Math.ceil(shown.length / size));
  useEffect(() => { if (page > pages - 1) setPage(pages - 1); }, [pages, page]);
  useEffect(() => setPage(0), [q]);
  const at = Math.min(page, pages - 1);
  const slice = shown.slice(at * size, at * size + size);

  const needPager = items.length > PER_PAGE[0]!;
  const needSearch = searchable && plain && items.length >= SEARCH_FROM;
  const cols = ths.reduce((n, th) => n + (Number(th.props.colSpan) || 1), 0) || 1;

  const click = (i: number) => setSort((s) => (!s || s.col !== i ? { col: i, dir: 1 } : s.dir === 1 ? { col: i, dir: -1 } : null));
  const head = sortable ? cloneElement(thead!, {}, cloneElement(headRows[0]!, {}, ths.map((th, i) => {
    const label = textOf(th.props.children).trim();
    if (!label || th.props["data-nosort"] != null) return th;
    const active = sort?.col === i;
    const Icon = !active ? ArrowUpDown : sort!.dir === 1 ? ArrowUp : ArrowDown;
    return cloneElement(th, {
      key: th.key ?? i, className: `${th.props.className ?? ""} sortable ${active ? "sorted" : ""}`.trim(),
      "aria-sort": active ? (sort!.dir === 1 ? "ascending" : "descending") : "none",
    }, <button type="button" className="th-sort" onClick={() => click(i)} title={`Sort by ${label}`}>{th.props.children}<Icon size={13} aria-hidden="true" /></button>);
  }))) : thead;

  const body = tbody ? cloneElement(tbody, {}, slice.length ? slice : terms.length ? <tr key="none"><td colSpan={cols} className="st-empty">No matches for “{q}”. <button type="button" className="link-btn" onClick={() => setQ("")}>Clear search</button></td></tr> : tbody.props.children) : null;
  const rebuilt = cloneElement(table, {}, parts.map((p) => (p === thead ? head : p === tbody ? body : p)));

  return (
    <div className={`smart-table ${className}`}>
      {(needSearch || actions) && (
        <div className="st-tools">
          {needSearch && (
            <label className="st-search">
              <Search size={15} aria-hidden="true" />
              <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={placeholder} aria-label={placeholder} />
              {q && <button type="button" onClick={() => setQ("")} aria-label="Clear search"><X size={14} /></button>}
            </label>
          )}
          {terms.length > 0 && <span className="st-count">{shown.length} of {items.length}</span>}
          {actions && <div className="st-actions">{actions}</div>}
        </div>
      )}
      <div className="table-wrap">{rebuilt}</div>
      {needPager && (
        <div className="st-pager">
          <span className="st-range">{shown.length ? `${at * size + 1}–${Math.min(shown.length, at * size + size)} of ${shown.length}` : "0 results"}</span>
          <label className="st-per">Rows per page
            <select value={per} onChange={(e) => setPer(Number(e.target.value))}>
              {PER_PAGE.map((n) => <option key={n} value={n}>{n}</option>)}
              <option value={0}>All</option>
            </select>
          </label>
          {pages > 1 && (
            <div className="st-pages" role="navigation" aria-label="Pages">
              <button type="button" disabled={at === 0} onClick={() => setPage(0)} aria-label="First page"><ChevronsLeft size={15} /></button>
              <button type="button" disabled={at === 0} onClick={() => setPage(at - 1)} aria-label="Previous page"><ChevronLeft size={15} /></button>
              {pageList(at, pages).map((p, i) => p < 0
                ? <span key={`gap${i}`} className="st-gap">…</span>
                : <button type="button" key={p} className={p === at ? "on" : ""} aria-current={p === at ? "page" : undefined} onClick={() => setPage(p)}>{p + 1}</button>)}
              <button type="button" disabled={at >= pages - 1} onClick={() => setPage(at + 1)} aria-label="Next page"><ChevronRight size={15} /></button>
              <button type="button" disabled={at >= pages - 1} onClick={() => setPage(pages - 1)} aria-label="Last page"><ChevronsRight size={15} /></button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** 1 … 4 5 [6] 7 8 … 20 (zero-based; -1 = gap). */
function pageList(at: number, pages: number) {
  if (pages <= 7) return Array.from({ length: pages }, (_, i) => i);
  const set = new Set([0, pages - 1, at - 1, at, at + 1].filter((p) => p >= 0 && p < pages));
  const list = [...set].sort((a, b) => a - b);
  const out: number[] = [];
  list.forEach((p, i) => { if (i && p - list[i - 1]! > 1) out.push(-1); out.push(p); });
  return out;
}
