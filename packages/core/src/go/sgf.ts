import { LETTERS, xyToVertex } from './position.ts';
import { hash, startPosition, vertexToXY, type GoPosition } from './position.ts';
import type { GameTree } from '../tree.ts';

export interface SgfMove {
  color: 'B' | 'W';
  vertex: string;
}

/**
 * One SGF node. `next` continues this sequence; `variations` are complete alternative game trees
 * branching off *this* node. Keeping the two apart is what makes the writer emit flat game records
 * instead of one nested parenthesis per move.
 */
export interface SgfNode {
  data: Record<string, string[]>;
  next: SgfNode | null;
  variations: SgfNode[];
}

/**
 * Reader/writer in-house on purpose: the npm packages that do this pull in node's `fs` (parseFile),
 * which cannot ship in a browser bundle.
 *   GameTree ::= '(' Sequence ')'      Sequence ::= Node (GameTree)* (';' Node (GameTree)*)*
 */
export function parseSgf(text: string): SgfNode {
  let i = 0;

  const skipWs = (): void => {
    while (i < text.length && /\s/.test(text[i]!)) i++;
  };

  const expect = (ch: string, what: string): void => {
    skipWs();
    if (text[i] !== ch) throw new Error(`SGF: expected ${what} ("${ch}") at ${i}, got "${text[i] ?? 'EOF'}"`);
    i++;
  };

  const readValue = (): string => {
    i++; // '['
    let out = '';
    while (i < text.length) {
      const c = text[i]!;
      if (c === '\\') {
        const next = text[i + 1];
        if (next === '\n') i += 2; // soft line break contributes nothing
        else {
          out += next ?? '';
          i += 2;
        }
        continue;
      }
      if (c === ']') {
        i++;
        return out;
      }
      out += c;
      i++;
    }
    throw new Error('SGF: unterminated property value');
  };

  const readTree = (): SgfNode => {
    expect('(', 'tree open');
    const head = readNode();
    let node = head;
    skipWs();
    while (text[i] === ';') {
      const nextNode = readNode();
      node.next = nextNode;
      node = nextNode;
      skipWs();
    }
    expect(')', 'tree close');
    return head;
  };

  const readNode = (): SgfNode => {
    expect(';', 'node start');
    const data: Record<string, string[]> = {};
    skipWs();
    while (i < text.length && /[A-Za-z]/.test(text[i]!)) {
      let id = '';
      while (i < text.length && /[A-Za-z]/.test(text[i]!)) id += text[i++]!;
      const values: string[] = [];
      skipWs();
      while (text[i] === '[') {
        values.push(readValue());
        skipWs();
      }
      if (values.length) data[id.toUpperCase()] = values;
      skipWs();
    }
    const node: SgfNode = { data, next: null, variations: [] };
    while (text[i] === '(') {
      node.variations.push(readTree());
      skipWs();
    }
    return node;
  };

  skipWs();
  return readTree();
}

function escapeValue(v: string): string {
  // Newlines are legal inside a property value; only `]` and `\` must be escaped.
  return v.replace(/\\/g, '\\\\').replace(/\]/g, '\\]');
}

export function stringifySgf(root: SgfNode): string {
  const nodeText = (n: SgfNode): string =>
    `;${Object.entries(n.data)
      .map(([k, vals]) => `${k}${vals.map((v) => `[${escapeValue(v)}]`).join('')}`)
      .join('')}${n.variations.map(stringifySgf).join('')}`;

  const walk = (n: SgfNode): string => {
    let out = nodeText(n);
    let cur = n.next;
    while (cur) {
      out += nodeText(cur);
      cur = cur.next;
    }
    return `(${out})`;
  };
  return walk(root);
}

/** SGF coords are 0-indexed letters from the top-left; our vertices are GTP-like from the bottom-left. */
export function sgfToVertex(code: string, size: number): string | null {
  if (code === '') return null; // the empty value is pass
  if (!/^[a-z]{2}$/.test(code)) return null;
  const x = code.charCodeAt(0) - 97;
  const y = code.charCodeAt(1) - 97;
  if (x < 0 || y < 0 || x >= size || y >= size) return null;
  return xyToVertex(x, y, size);
}

export function vertexToSgf(vertex: string, size: number): string {
  if (vertex.toUpperCase() === 'PASS') return '';
  const col = LETTERS.indexOf(vertex[0] ?? '');
  const row = Number(vertex.slice(1));
  if (col < 0 || col >= size || !Number.isInteger(row) || row < 1 || row > size) {
    throw new Error(`SGF: invalid GTP coordinate "${vertex}"`);
  }
  return `${String.fromCharCode(97 + col)}${String.fromCharCode(97 + (size - row))}`;
}

export interface SgfMeta {
  size?: number;
  komi?: number;
  handicap?: number;
  black?: string;
  white?: string;
  date?: string;
  result?: string;
  comment?: string;
  setup?: { black: string[]; white: string[] };
  firstPlayer?: 'B' | 'W';
}

export function toSgf(moves: SgfMove[], meta: SgfMeta = {}): string {
  const size = meta.size ?? 19;
  const data: SgfNode['data'] = { FF: ['4'], GM: ['1'], CA: ['UTF-8'], SZ: [String(size)] };
  if (meta.komi !== undefined) data.KM = [String(meta.komi)];
  if (meta.handicap) data.HA = [String(meta.handicap)];
  if (meta.setup?.black.length) data.AB = meta.setup.black.map((vertex) => vertexToSgf(vertex, size));
  if (meta.setup?.white.length) data.AW = meta.setup.white.map((vertex) => vertexToSgf(vertex, size));
  if (meta.firstPlayer) data.PL = [meta.firstPlayer];
  if (meta.black) data.PB = [meta.black];
  if (meta.white) data.PW = [meta.white];
  if (meta.date) data.DT = [meta.date];
  if (meta.result) data.RE = [meta.result];
  if (meta.comment) data.C = [meta.comment];

  const head: SgfNode = { data, next: null, variations: [] };
  let cursor = head;
  for (const m of moves) {
    const next: SgfNode = { data: { [m.color]: [vertexToSgf(m.vertex, size)] }, next: null, variations: [] };
    cursor.next = next;
    cursor = next;
  }
  return stringifySgf(head);
}

export interface ParsedSgf {
  size: number;
  komi: number;
  handicap: number;
  firstPlayer: 'B' | 'W';
  setup: { black: string[]; white: string[] };
  mainLine: SgfMove[];
  /** Branches hanging off the main line, recorded at the ply they diverge from. */
  variations: { atPly: number; moves: SgfMove[] }[];
  meta: SgfMeta;
}

function moveOf(node: SgfNode, size: number): SgfMove | null {
  if (node.data.B && node.data.W) throw new Error('SGF: a node cannot contain both B and W moves');
  if (node.data.B) {
    if (node.data.B.length !== 1) throw new Error('SGF: a B move must have exactly one coordinate');
    return { color: 'B', vertex: moveVertex(node.data.B[0] ?? '', size) };
  }
  if (node.data.W) {
    if (node.data.W.length !== 1) throw new Error('SGF: a W move must have exactly one coordinate');
    return { color: 'W', vertex: moveVertex(node.data.W[0] ?? '', size) };
  }
  return null;
}

function moveVertex(code: string, size: number): string {
  if (code === '') return 'PASS';
  const vertex = sgfToVertex(code, size);
  if (!vertex) throw new Error(`SGF: invalid move coordinate "${code}"`);
  return vertex;
}

const chainOf = (node: SgfNode | null, size: number): SgfMove[] => {
  const out: SgfMove[] = [];
  for (let cur: SgfNode | null = node; cur; cur = cur.next) {
    const m = moveOf(cur, size);
    if (m) out.push(m);
  }
  return out;
};

export function fromSgf(text: string): ParsedSgf {
  const root = parseSgf(text);
  const size = Number(root.data.SZ?.[0] ?? 19);
  const komi = Number(root.data.KM?.[0] ?? 7.5);
  const handicap = Number(root.data.HA?.[0] ?? 0);
  const explicitFirstPlayer = root.data.PL?.[0]?.toUpperCase();
  if (!Number.isInteger(size) || size < 2 || size > 25) throw new Error(`SGF: invalid board size ${size}`);
  if (!Number.isFinite(komi)) throw new Error(`SGF: invalid komi ${root.data.KM?.[0]}`);
  if (!Number.isInteger(handicap) || handicap < 0) throw new Error(`SGF: invalid handicap ${root.data.HA?.[0]}`);
  if (explicitFirstPlayer && explicitFirstPlayer !== 'B' && explicitFirstPlayer !== 'W') {
    throw new Error(`SGF: invalid player to move ${root.data.PL?.[0]}`);
  }
  const setupVertices = (color: 'AB' | 'AW'): string[] => (root.data[color] ?? []).flatMap((code) => {
    const [from, to, extra] = code.split(':');
    if (extra !== undefined) throw new Error(`SGF: invalid ${color} setup range "${code}"`);
    const first = sgfToVertex(from ?? '', size);
    if (!first) throw new Error(`SGF: invalid ${color} setup coordinate "${code}"`);
    if (to === undefined) return [first];
    const last = sgfToVertex(to, size);
    const a = vertexToXY(first, size);
    const b = last ? vertexToXY(last, size) : null;
    if (!a || !b) throw new Error(`SGF: invalid ${color} setup range "${code}"`);
    const vertices: string[] = [];
    for (let y = Math.min(a[1], b[1]); y <= Math.max(a[1], b[1]); y++) {
      for (let x = Math.min(a[0], b[0]); x <= Math.max(a[0], b[0]); x++) vertices.push(xyToVertex(x, y, size));
    }
    return vertices;
  });
  const parsed: ParsedSgf = {
    size,
    komi,
    handicap,
    firstPlayer: explicitFirstPlayer as 'B' | 'W' | undefined ?? (handicap >= 2 ? 'W' : 'B'),
    setup: {
      black: setupVertices('AB'),
      white: setupVertices('AW'),
    },
    mainLine: [],
    variations: [],
    meta: {
      size,
      komi,
      handicap: Number(root.data.HA?.[0] ?? 0),
      black: root.data.PB?.[0],
      white: root.data.PW?.[0],
      date: root.data.DT?.[0],
      result: root.data.RE?.[0],
    },
  };

  let ply = 0;
  for (let cur: SgfNode | null = root; cur; cur = cur.next) {
    if (cur !== root) {
      const m = moveOf(cur, size);
      if (m) parsed.mainLine.push(m);
      ply += 1;
    }
    for (const v of cur.variations) {
      const branch = chainOf(v, size);
      if (branch.length) parsed.variations.push({ atPly: ply, moves: branch });
    }
  }
  return parsed;
}

/** Creates a Go root position from SGF setup properties, including side-to-move and superko state. */
export function goPositionFromSgf(parsed: ParsedSgf): GoPosition {
  const position = startPosition({ size: parsed.size, komi: parsed.komi });
  const seen = new Set<string>();
  for (const [vertices, color, sign] of [
    [parsed.setup.black, 'black', 1],
    [parsed.setup.white, 'white', -1],
  ] as const) {
    for (const vertex of vertices) {
      const xy = vertexToXY(vertex, parsed.size);
      if (!xy || seen.has(vertex)) throw new Error(`SGF: overlapping or invalid setup stone ${vertex}`);
      seen.add(vertex);
      position.cells[xy[1]][xy[0]] = sign;
      position.setup[color].push(vertex);
    }
  }
  position.firstMover = parsed.firstPlayer === 'B' ? 'black' : 'white';
  position.toMove = position.firstMover;
  position.history = [hash(position.cells)];
  return position;
}

/** Replays main line + variations into a tree. `toMove` turns (color, vertex) into the game's move type. */
export function applySgfToTree<P, M>(
  tree: GameTree<P, M>,
  parsed: ParsedSgf,
  toMove: (color: 'B' | 'W', vertex: string) => M,
  options: { rootPosition: P; sideToMove: (position: P) => 'B' | 'W' },
): { leafId: string; variationLeaves: string[] } {
  tree.resetRoot(options.rootPosition);
  let leaf = tree.rootId;
  for (const m of parsed.mainLine) {
    if (options.sideToMove(tree.node(leaf).position) !== m.color) {
      throw new Error(`SGF: unexpected ${m.color} move at ${m.vertex}; wrong player to move`);
    }
    leaf = tree.append(leaf, toMove(m.color, m.vertex), { rawMove: m.vertex }).id;
  }

  const variationLeaves: string[] = [];
  for (const v of parsed.variations) {
    const path = tree.path(leaf).slice(0, v.atPly + 1);
    let at = path[path.length - 1] ?? tree.rootId;
    for (const m of v.moves) {
      try {
        if (options.sideToMove(tree.node(at).position) !== m.color) {
          throw new Error(`SGF: unexpected ${m.color} move at ${m.vertex}; wrong player to move`);
        }
        at = tree.append(at, toMove(m.color, m.vertex), { rawMove: m.vertex, fromVariation: true }).id;
      } catch {
        break; // a branch that turns illegal mid-way is kept as far as it is legal
      }
    }
    variationLeaves.push(at);
  }
  return { leafId: leaf, variationLeaves };
}
