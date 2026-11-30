'use client';

import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import {
  BLITZ_PRESETS,
  chain,
  GameTree,
  formatRemaining,
  goAdapter,
  positionKey,
  remainingNow,
  scoreArea,
  startPosition,
  terminal,
  tryMove,
  vertexToXY,
  xyToVertex,
  type AnalysisPacket,
  type ClockState,
  type GoPosition,
  type Side,
  type TimeControl,
} from '@sanyi/core';
import { audit, buildReview, explain, type AuditResult, type Explanation } from '@sanyi/engine/browser';
import { GoBoard } from '@/components/GoBoard';
import { bridge, type Capabilities } from '@/lib/bridge';

type Mode = 'match' | 'learn';
type Phase = 'connecting' | 'no-bridge' | 'user' | 'engine' | 'scoring' | 'over';

/** One record per page load, so a reload never overwrites an earlier game. */
const GAME_ID = typeof window === 'undefined' ? 'go' : `go-${Date.now().toString(36)}`;

function nodeMoves(tree: GameTree<GoPosition, string>, id: string): string[] {
  return tree.node(id).position.moves;
}

/** Position identity for a move prefix — the key the batched review cache is indexed by. */
function keyOf(moves: string[]): string {
  let pos = startPosition();
  for (const m of moves) {
    const r = tryMove(pos, m);
    if (!r.ok || !r.position) break;
    pos = r.position;
  }
  return positionKey(pos);
}

export default function Play() {
  const treeRef = useRef(new GameTree(goAdapter));
  const [, force] = useReducer((x: number) => x + 1, 0);
  const [cur, setCur] = useState(() => treeRef.current.rootId);
  const [view, setView] = useState(() => treeRef.current.rootId);
  const [mode, setMode] = useState<Mode>('match');
  const [tcIndex, setTcIndex] = useState(0);
  const [phase, setPhase] = useState<Phase>('connecting');
  const [caps, setCaps] = useState<Capabilities | null>(null);
  const [clock, setClock] = useState<ClockState | null>(null);
  const [deadStones, setDeadStones] = useState<string[]>([]);
  const [now, setNow] = useState(Date.now());
  const [packets, setPackets] = useState<Record<string, AnalysisPacket>>({});
  const [engineThinking, setEngineThinking] = useState('');
  const [notice, setNotice] = useState('');
  const [userColor] = useState<Side>('black');
  const [tab, setTab] = useState<'engine' | 'review'>('engine');
  const [review, setReview] = useState<Explanation | null>(null);
  const [reviewAudit, setReviewAudit] = useState<AuditResult | null>(null);
  const [reviewing, setReviewing] = useState(false);
  const [reviewErr, setReviewErr] = useState('');
  /** Every user move gets a real engine number, at the cost of one extra search per move. */
  const [recordQuality, setRecordQuality] = useState(true);
  const adoptRef = useRef(false);
  const aliveRef = useRef(true);
  const commitInFlightRef = useRef(false);
  const commitRef = useRef<(atNode: string, vertex: string, by: 'user' | 'engine') => Promise<void>>(async () => {});
  /** The bridge names the game (it never overwrites an existing record), so the page follows its id. */
  const gameIdRef = useRef<string>(GAME_ID);
  /** Lets the mount effect start the first game without a dependency cycle. */
  const newGameRef = useRef<(() => Promise<void>) | null>(null);

  const tc = BLITZ_PRESETS[tcIndex]!.tc as TimeControl;
  const tree = treeRef.current;
  const pos = tree.node(view).position;
  const packet = packets[view];
  const isUserTurn = pos.toMove === userColor;

  const blitzVisits = useMemo(() => {
    const b = caps?.throughput?.budgets as { blitzMoveVisits?: number } | undefined;
    return b?.blitzMoveVisits ?? 20;
  }, [caps]);

  const learnVisits = Math.max(100, blitzVisits * 2);
  /** Review budget per position. 120 is the noise/speed trade-off we measured; raise it for conclusions. */
  const reviewVisits = Math.max(120, blitzVisits);

  useEffect(() => {
    aliveRef.current = true;
    const attach = () =>
      bridge
        .connect()
        .then((c) => {
          setCaps(c);
          setPhase((prev) => (prev === 'connecting' || prev === 'no-bridge' ? 'user' : prev));
        })
        .catch(() => setPhase((prev) => (prev === 'user' || prev === 'engine' ? prev : 'no-bridge')));
    attach();
    // Without this the very first game of a fresh page has no record at all: recordStart only
    // happens in newGame(), which nothing called on mount.
    const startedOnce = { done: false };
    const kickoff = setInterval(() => {
      if (startedOnce.done || !bridge.connected) return;
      startedOnce.done = true;
      clearInterval(kickoff);
      void newGameRef.current?.();
    }, 400);
    // The bridge is a separate process the user may restart; a dead socket must come back by itself.
    const retry = setInterval(() => {
      if (!bridge.connected && !bridge.isConnecting) void attach();
    }, 3000);
    const t = setInterval(() => setNow(Date.now()), 250);
    return () => {
      aliveRef.current = false;
      clearInterval(t);
      clearInterval(retry);
      clearInterval(kickoff);
    };
  }, []);

  const strength = caps?.engines[0]?.strength;
  const tier = caps?.engines[0]?.tier;

  const store = useCallback((id: string, p: AnalysisPacket) => setPackets((prev) => ({ ...prev, [id]: p })), []);

  /** The engine's turn. Untimed keeps escalating its budget until you adopt the current move. */
  const runEngine = useCallback(
    async (atNode: string) => {
      const moves = nodeMoves(treeRef.current, atNode);
      setPhase('engine');
      setEngineThinking(tc.kind === 'untimed' ? '不限时：引擎持续加算，可随时采纳' : `快棋：${blitzVisits} visits`);
      try {
        if (tc.kind === 'untimed') {
          let visits = 100;
          let chosen = 'PASS';
          while (aliveRef.current && visits <= 30_000) {
            const r = await bridge.best(moves, { kind: 'visits', n: visits }, (p) => store(atNode, p));
            store(atNode, r.packet);
            chosen = r.best;
            if (adoptRef.current) break;
            visits *= 3;
          }
          adoptRef.current = false;
          setEngineThinking('');
          await commitRef.current(atNode, chosen, 'engine');
        } else {
          const r = await bridge.best(moves, { kind: 'visits', n: blitzVisits });
          store(atNode, r.packet);
          setEngineThinking('');
          await commitRef.current(atNode, r.best, 'engine');
        }
      } catch (e) {
        setNotice(`引擎失败：${(e as Error).message}`);
        setEngineThinking('');
        setPhase('engine');
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [blitzVisits, store, tc],
  );

  /** Ask the bridge to analyse a position in the background; never blocks the player. */
  const analyze = useCallback(
    (id: string) => {
      if (!bridge.connected) return;
      const moves = nodeMoves(treeRef.current, id);
      void bridge
        .analyze(moves, { kind: 'visits', n: learnVisits })
        .then((a) => store(id, a.packet))
        .catch(() => {});
    },
    [learnVisits, store],
  );

  const commit = useCallback(
    async (atNode: string, vertex: string, by: 'user' | 'engine') => {
      if (commitInFlightRef.current) return;
      commitInFlightRef.current = true;
      const t = treeRef.current;
      try {
        const current = t.node(atNode).position;
        const legal = tryMove(current, vertex);
        if (!legal.ok) {
          setNotice(`非法着法：${legal.reason}`);
          return;
        }
        if (tc.kind !== 'untimed') {
          let result: Awaited<ReturnType<typeof bridge.clockMove>>;
          try {
            result = await bridge.clockMove(gameIdRef.current, legal.position!.moves);
          } catch (e) {
            setNotice(`棋钟连接失败：${(e as Error).message}`);
            setPhase('user');
            return;
          }
          setClock(result.clock);
          if (result.clock.finished?.reason === 'timeout') {
            const winner = result.clock.finished.winner;
            const text = winner === 'black' ? 'B+T' : 'W+T';
            setPhase('over');
            setNotice(`超时，${winner === 'black' ? '黑' : '白'}胜`);
            void bridge.recordEnd(gameIdRef.current, text, 'timeout').catch(() => {});
            return;
          }
        }
        const node = t.append(atNode, vertex, { rawMove: vertex });
        setCur(node.id);
        setView(node.id);
        force();
        await bridge.recordMove({ gameId: gameIdRef.current, moves: node.position.moves, by, forceEval: recordQuality });
        const term = terminal(node.position);
        if (term?.over) {
          finish(node.position);
          return;
        }
        if (node.position.toMove !== userColor) void runEngine(node.id);
        else {
          setPhase('user');
          if (mode === 'learn' || recordQuality) analyze(node.id);
        }
      } catch (e) {
        setPhase('over');
        setNotice(`保存棋谱失败，对局已停止：${(e as Error).message}`);
        void bridge.recordEnd(gameIdRef.current, '?', 'record-error').catch(() => {});
      } finally {
        commitInFlightRef.current = false;
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [analyze, mode, recordQuality, runEngine, tc, userColor],
  );

  const finish = useCallback(
    (_p: GoPosition) => {
      setDeadStones([]);
      setPhase('scoring');
      setNotice('双方连续虚着：点击棋盘上的死子棋块进行标记，再确认计分。');
    },
    [],
  );
  commitRef.current = commit;

  const toggleDeadGroup = useCallback((vertex: string) => {
    const position = treeRef.current.node(cur).position;
    const xy = vertexToXY(vertex, position.size);
    if (!xy || position.cells[xy[1]]?.[xy[0]] === 0) return;
    const group = chain(position.cells, xy[0], xy[1]).stones.map(([x, y]) => xyToVertex(x, y, position.size));
    setDeadStones((current) => group.every((stone) => current.includes(stone))
      ? current.filter((stone) => !group.includes(stone))
      : [...new Set([...current, ...group])]);
  }, [cur]);

  const confirmScore = useCallback(() => {
    const s = scoreArea(treeRef.current.node(cur).position, deadStones);
    const text = `${s.winner === 'black' ? '黑胜' : s.winner === 'white' ? '白胜' : '和'} ${Math.abs(s.margin).toFixed(1)} 目`;
    setPhase('over');
    setNotice(`计分确认：黑 ${s.black} ／ 白 ${s.white} + 贴目 ${s.komi} → ${text}`);
    void bridge.recordEnd(gameIdRef.current, text, 'two-passes').catch(() => {});
  }, [cur, deadStones]);

  /** Review rows are keyed by ply along the recorded main line. */
  const jumpTo = useCallback((ply: number) => {
    const t = treeRef.current;
    const line = t.mainLineFrom(t.rootId);
    const id = line[ply + 1];
    if (id) setView(id);
  }, []);

  const play = useCallback(
    (vertex: string) => {
      if (phase !== 'user' || !isUserTurn) return;
      const t = treeRef.current;
      const r = tryMove(t.node(cur).position, vertex);
      if (!r.ok) {
        setNotice(`非法着法：${r.reason}`);
        return;
      }
      setNotice('');
      void commit(cur, vertex, 'user').catch((e) => setNotice(`落子失败：${(e as Error).message}`));
    },
    [commit, cur, isUserTurn, phase],
  );

  const newGame = useCallback(async () => {
    void bridge.recordEnd(gameIdRef.current, '?', 'abandoned').catch(() => {});
    adoptRef.current = false;
    setPackets({});
    setDeadStones([]);
    setNotice('');
    treeRef.current = new GameTree(goAdapter);
    const root = treeRef.current.rootId;
    setCur(root);
    setView(root);
    force();
    setPhase('connecting');
    const started = await bridge
      .recordStart({ gameId: GAME_ID, mode, tc, userColor })
      .catch(() => ({ gameId: GAME_ID }));
    gameIdRef.current = started.gameId;
    if (tc.kind !== 'untimed') {
      const r = await bridge.clockStart(started.gameId, tc, 'black').catch(() => null);
      setClock(r?.clock ?? null);
    } else {
      setClock(null);
    }
    setPhase('user');
    if (userColor !== 'black') void runEngine(root);
  }, [mode, runEngine, tc, userColor]);

  newGameRef.current = newGame;

  /** One batched engine pass over the finished main line, then deterministic sentences. */
  const runReview = useCallback(async () => {
    const moves = treeRef.current.node(cur).position.moves;
    if (moves.length < 4) {
      setReviewErr('这盘不足 4 手，复盘没有意义');
      return;
    }
    setReviewing(true);
    setReviewErr('');
    setTab('review');
    try {
      const r = await bridge.review(moves, reviewVisits);
      if (r.error || !r.packets) throw new Error(r.error ?? '引擎没有返回复盘数据');
      const cache = new Map<string, AnalysisPacket>();
      for (const item of r.packets) cache.set(keyOf(moves.slice(0, item.ply)), item.packet);
      const analyze = async (ms: string[]): Promise<AnalysisPacket> => {
        const hit = cache.get(keyOf(ms));
        if (hit) return hit;
        // Counterfactual positions are not in the batch, so they get their own search.
        const a = await bridge.analyze(ms, { kind: 'visits', n: reviewVisits });
        return a.packet;
      };
      const bundle = await buildReview(moves, analyze, {
        gameId: gameIdRef.current,
        userColor,
        mode,
        engine: caps?.engines[0]?.strength ? { note: caps.engines[0].strength.note, throughput: caps.engines[0].strength.throughput } : undefined,
      });
      const ex = explain(bundle, { minPpToShow: 4 });
      setReviewAudit(audit(ex, bundle));
      setReview(ex);
    } catch (e) {
      setReviewErr((e as Error).message);
    } finally {
      setReviewing(false);
    }
  }, [caps, cur, mode, reviewVisits, userColor]);

  const resign = () => {
    if (phase === 'scoring' || phase === 'over') return;
    setPhase('over');
    const text = `${userColor === 'black' ? 'W' : 'B'}+R`;
    setNotice(`你认输，${userColor === 'black' ? '白' : '黑'}胜（引擎）`);
    void bridge.recordEnd(gameIdRef.current, text, 'resign').catch(() => {});
  };

  const path = tree.path(cur);
  const viewIdx = path.indexOf(view);

  return (
    <main className="shell">
      <header className="bar">
        <strong>三弈 · 围棋</strong>
        <span className="badge" data-tier={tier}>
          对手：{strength ? `${strength.note}${strength.measured ? '' : '（未实测）'}` : '未连接'}
        </span>
        <span className={`dot ${phase === 'connecting' ? 'wait' : tier === 'native' ? 'ok' : 'bad'}`} />
        <label>
          模式
          <select value={mode} onChange={(e) => setMode(e.target.value as Mode)} disabled={phase === 'engine'}>
            <option value="match">比赛（不讲解、不可提问）</option>
            <option value="learn">学习（引擎数据 + 可推演）</option>
          </select>
        </label>
        <label>
          赛制
          <select value={tcIndex} onChange={(e) => setTcIndex(Number(e.target.value))}>
            {BLITZ_PRESETS.map((p, i) => (
              <option key={p.label} value={i}>{p.label}</option>
            ))}
          </select>
        </label>
        <label className="toggle" title="每手棋都让引擎单独算一遍，用来量化你这一手亏了多少；代价是每手多等约 2 秒">
          <input type="checkbox" checked={recordQuality} onChange={(e) => setRecordQuality(e.target.checked)} />
          完整记录每手质量
        </label>
        <button onClick={newGame}>新对局</button>
        <button onClick={resign} disabled={phase === 'over' || phase === 'scoring'}>认输</button>
        {phase === 'scoring' && <button onClick={confirmScore}>确认计分</button>}
        <button onClick={() => play('PASS')} disabled={!isUserTurn || phase !== 'user'}>虚着</button>
        {tc.kind === 'untimed' && phase === 'engine' && (
          <button className="adopt" onClick={() => (adoptRef.current = true)}>
            采纳当前着法
          </button>
        )}
        {phase === 'engine' && !engineThinking && <button onClick={() => void runEngine(cur)}>重试引擎</button>}
      </header>

      {mode === 'learn' && (
        <p className="disclaimer">引擎不提供思考过程，以下是搜索数据与对数据的推断。</p>
      )}

      <section className="board-area">
        <GoBoard
          pos={pos}
          onPlay={play}
          disabled={phase !== 'user' || !isUserTurn}
          onMarkDead={phase === 'scoring' ? toggleDeadGroup : undefined}
          deadStones={deadStones}
          lastMove={tree.node(view).rawMove}
          suggestion={mode === 'learn' ? packet?.candidates[0]?.move : undefined}
          ownership={mode === 'learn' ? packet?.score?.ownershipGrid : undefined}
        />

        <aside className="rail">
          <h3>棋谱（{path.length - 1} 手）</h3>
          <ol className="movelist">
            {path.slice(1).map((id, i) => (
              <li key={id} className={id === view ? 'sel' : ''}>
                <button onClick={() => setView(id)}>{i + 1}. {tree.node(id).rawMove}</button>
                {packets[id] ? <em className="ev">{fmt(packets[id])}</em> : null}
              </li>
            ))}
          </ol>
          <div className="nav">
            <button onClick={() => setView(path[Math.max(0, viewIdx - 1)] ?? tree.rootId)}>←</button>
            <button onClick={() => setView(path[Math.min(path.length - 1, viewIdx + 1)] ?? cur)}>→</button>
            <button onClick={() => setView(cur)}>末</button>
          </div>
          {phase === 'scoring' && <p className="muted">点击死子棋块标记（红圈），然后确认计分。</p>}
        </aside>

        <aside className="panel">
          <div className="tabs">
            <button className={tab === 'engine' ? 'on' : ''} onClick={() => setTab('engine')}>引擎数据</button>
            <button className={tab === 'review' ? 'on' : ''} onClick={() => setTab('review')}>
              复盘{reviewing ? '（算中…）' : ''}
            </button>
          </div>

          {tab === 'engine' && (
            <>
              {!packet && <p className="muted">（本局面尚无引擎数据）</p>}
              {packet && (
                <>
                  <table className="cands">
                    <thead>
                      <tr><th>着法</th><th>visits</th><th>胜率</th><th>目差</th></tr>
                    </thead>
                    <tbody>
                      {packet.candidates.slice(0, 5).map((c) => (
                        <tr key={c.move}>
                          <td>{c.label}</td>
                          <td>{c.visits}</td>
                          <td>{c.winrate !== undefined ? (c.winrate * 100).toFixed(1) + '%' : '—'}</td>
                          <td>{c.score.kind === 'points' ? (c.score.lead >= 0 ? '+' : '') + c.score.lead.toFixed(1) : '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  <p className="muted small">
                    用时 {packet.meta.elapsedMs} ms · {packet.meta.params.visits} visits · 后端 {packet.meta.backendId}
                  </p>
                  {packet.candidates[0]?.pv?.length ? (
                    <p className="pv">主线：{packet.candidates[0].pv.slice(0, 12).join(' ')}</p>
                  ) : null}
                  {packet.insufficiency.length > 0 && (
                    <p className="warn">数据不足：{packet.insufficiency.join(', ')}</p>
                  )}
                </>
              )}
              {engineThinking && <p className="thinking">{engineThinking}</p>}
              {packet?.score?.ownershipGrid && (
                <p className="muted small">棋盘热度 = 引擎归属判断（黑正白负），来自 includeOwnership。</p>
              )}
            </>
          )}

          {tab === 'review' && (
            <>
              <div className="reviewbar">
                <button onClick={runReview} disabled={reviewing}>
                  {review ? '重新复盘' : '复盘这盘'} · 每点 {reviewVisits} visits
                </button>
                {reviewing && <span className="thinking">批量分析中（一次查询共享搜索树）…</span>}
              </div>
              {reviewErr && <p className="warn">{reviewErr}</p>}
              {!review && !reviewing && !reviewErr && (
                <p className="muted">还没复盘。复盘不接任何外部 API：每句话只引用引擎数字或棋盘规则事实。</p>
              )}
              {review && (
                <div className="review">
                  <h4>总评</h4>
                  {review.headline.map((sen, i) => <Sent key={`h${i}`} sen={sen} />)}
                  <h4>伤你的 {review.moves.length} 手（阈值 4pp）</h4>
                  {review.moves.length === 0 && <p className="muted">没有超过阈值的着法。</p>}
                  {review.moves.map((m) => (
                    <div className="mv" key={m.ply}>
                      <button className="jump" onClick={() => jumpTo(m.ply)} title="跳到这一手">
                        第 {m.moveNumber} 手 {m.vertex} · {m.lossPp}pp · {m.severity}
                      </button>
                      {m.sentences.map((sen, i) => <Sent key={`${m.ply}-${i}`} sen={sen} />)}
                    </div>
                  ))}
                  <details className="limits">
                    <summary>这套解读的边界</summary>
                    {review.limits.map((l, i) => <p key={i} className="muted small">{l}</p>)}
                  </details>
                  {reviewAudit && (
                    <p className={reviewAudit.ok ? 'audit ok' : 'audit bad'}>
                      审计：{reviewAudit.total} 个证据指针，{reviewAudit.bad.length} 个对不上
                      {reviewAudit.bad.length > 0 && `（${reviewAudit.bad.slice(0, 3).map((b) => b.path).join(', ')}）`}
                    </p>
                  )}
                </div>
              )}
            </>
          )}
        </aside>
      </section>

      <footer className="bar">
        {tc.kind !== 'untimed' && clock ? (
          <span className="clocks">
            黑 {formatRemaining(Math.max(0, clock.toMove === 'black' ? remainingNow(clock, tc, now) : clock.main.black))}
            {' / '}
            白 {formatRemaining(Math.max(0, clock.toMove === 'white' ? remainingNow(clock, tc, now) : clock.main.white))}
            {tc.kind === 'byoyomi' ? ` · 读秒 ${clock.periods[clock.toMove]}` : ''}
          </span>
        ) : (
          <span className="muted">不限时 · 引擎不设上限（按「采纳当前着法」落子）</span>
        )}
        {notice && <span className="notice">{notice}</span>}
        {phase === 'no-bridge' && (
          <span className="warn">未连到本地引擎桥：先跑 <code>npm run bridge</code></span>
        )}
      </footer>
    </main>
  );
}

/** One sentence plus the field paths it is allowed to cite; a broken pointer greys it out. */
function Sent({ sen }: { sen: import('@sanyi/engine/browser').Sentence }) {
  return (
    <p className={`sent ${sen.provenance}`}>
      {sen.text}
      {sen.evidence.map((e) => (
        <code className="ev" key={e} title={`证据：${e}`}>
          {e.replace(/^rows\[/, '').replace(/\]/, '')}
        </code>
      ))}
    </p>
  );
}

function fmt(p?: AnalysisPacket): string {
  if (!p) return '';
  const c = p.candidates[0];
  if (!c) return '';
  const wr = c.winrate !== undefined ? `${(c.winrate * 100).toFixed(0)}%` : '';
  const pts = c.score.kind === 'points' ? `${c.score.lead >= 0 ? '+' : ''}${c.score.lead.toFixed(1)}` : '';
  return `${c.label} ${wr} ${pts}`;
}
