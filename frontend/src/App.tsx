import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom';

type Screen = 'overview' | 'experiment' | 'recovery' | 'history' | 'design';
type Params = {
  clients: number; capacity: number; base_latency_ms: number; chaos_delay_ms: number;
  inject_429: boolean; rate_limit_enabled: boolean; rate_limit: number; burst_capacity: number;
  idempotency_enabled: boolean; duplicate_percent: number; optimistic_lock: boolean;
  graceful_degradation: boolean; heavy_slots: number;
  auto_retry_enabled: boolean; max_retries: number; base_backoff_ms: number; max_backoff_ms: number; timeout_ms: number;
};
type Point = { t_ms: number; requests: number; p95_ms: number; error_rate: number };
type RetryEvent = { client_id: number; attempt: number; trigger: string; status: string; retry_after_ms: number; attempt_latency_ms: number; at_ms: number; backoff_ms: number; result: string; final_status: string };
type Result = {
  clients: number; capacity: number; remaining: number; success: number; conflict: number;
  rate_limited: number; chaos_429: number; degraded_accepted: number; heavy_processed: number;
  duplicate_hits: number; retries: number; optimistic_retries: number; optimistic_conflicts: number; p95_ms: number;
  error_rate: number; attempt_error_rate: number; elapsed_ms: number; timeline: Point[]; retry_log: RetryEvent[]; note: string;
};
type Run = { id: string; createdAt: string; params: Params; result: Result };

const initialParams: Params = {
  clients: 50, capacity: 35, base_latency_ms: 30, chaos_delay_ms: 350, inject_429: false,
  rate_limit_enabled: true, rate_limit: 70, burst_capacity: 40, idempotency_enabled: true, duplicate_percent: 10,
  optimistic_lock: true, graceful_degradation: true, heavy_slots: 8,
  auto_retry_enabled: true, max_retries: 2, base_backoff_ms: 100, max_backoff_ms: 1200, timeout_ms: 500,
};
const presets: Record<'spike' | 'intermittent', { title: string; summary: string; params: Params }> = {
  spike: { title: 'スパイク集中', summary: '100並列の短時間集中。Token Bucketと重い処理枠で受付を守ります。', params: {
    ...initialParams, clients: 100, capacity: 60, rate_limit: 80, burst_capacity: 45, duplicate_percent: 15,
    graceful_degradation: true, heavy_slots: 8, auto_retry_enabled: true, max_retries: 2, base_backoff_ms: 100, timeout_ms: 600,
  } },
  intermittent: { title: '瞬断・遅延', summary: '一部リクエストへ429と800ms遅延を注入。タイムアウト後の復旧を観察します。', params: {
    ...initialParams, clients: 60, capacity: 45, base_latency_ms: 40, inject_429: true, chaos_delay_ms: 800,
    rate_limit: 90, burst_capacity: 70, duplicate_percent: 10, graceful_degradation: true, heavy_slots: 12,
    auto_retry_enabled: true, max_retries: 3, base_backoff_ms: 150, max_backoff_ms: 1500, timeout_ms: 350,
  } },
};
const historyKey = 'resilience-lab-runs-v3';
const sessionKey = 'resilience-lab-session-v1';
function getSessionId() {
  let id = localStorage.getItem(sessionKey);
  if (!id) { id = crypto.randomUUID(); localStorage.setItem(sessionKey, id); }
  return id;
}
const readHistory = (): Run[] => {
  try { return JSON.parse(localStorage.getItem(historyKey) || '[]') as Run[]; }
  catch { return []; }
};
const num = (value: number) => new Intl.NumberFormat('ja-JP').format(value);

export default function App() {
  const location = useLocation();
  const routerNavigate = useNavigate();
  const screen: Screen = location.pathname === '/experiment' ? 'experiment' : location.pathname === '/recovery' ? 'recovery' : location.pathname === '/history' ? 'history' : location.pathname === '/design' ? 'design' : 'overview';
  const [params, setParams] = useState<Params>(initialParams);
  const [result, setResult] = useState<Result | null>(null);
  const [resultParams, setResultParams] = useState<Params | null>(null);
  const [runs, setRuns] = useState<Run[]>(readHistory);
  const [selectedRun, setSelectedRun] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState('');
  const [menuOpen, setMenuOpen] = useState(false);

  const latest = runs[0];
  const update = <K extends keyof Params>(key: K, value: Params[K]) => setParams(current => ({ ...current, [key]: value }));
  const navigate = (next: Screen) => { routerNavigate({ overview: '/', experiment: '/experiment', recovery: '/recovery', history: '/history', design: '/design' }[next]); setMenuOpen(false); window.scrollTo({ top: 0, behavior: 'smooth' }); };

  useEffect(() => {
    let current = true;
    fetch('/api/experiments/history?limit=30', { headers: { 'X-Lab-Session': getSessionId() } })
      .then(response => { if (!response.ok) throw new Error('履歴APIに接続できません'); return response.json(); })
      .then(body => {
        if (!current) return;
        const merged = new Map<string, Run>();
        for (const run of [...body.runs as Run[], ...readHistory()]) merged.set(run.id, run);
        const serverRuns = [...merged.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 30);
        setRuns(serverRuns); localStorage.setItem(historyKey, JSON.stringify(serverRuns));
      })
      .catch(() => { /* Keep the browser cache available if the API is offline. */ });
    return () => { current = false; };
  }, []);

  useEffect(() => {
    if ((screen === 'experiment' || screen === 'recovery') && !result && latest) {
      setParams(latest.params); setResultParams(latest.params); setResult(latest.result); setSelectedRun(latest.id);
    }
  }, [screen, result, latest]);

  async function execute(override?: Params) {
    const activeParams = override || params;
    if (override) setParams(override);
    setRunning(true); setError('');
    try {
      const response = await fetch('/api/experiments/run', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Lab-Session': getSessionId() }, body: JSON.stringify(activeParams),
      });
      const body = await response.json();
      if (!response.ok) throw new Error(typeof body.detail === 'string' ? body.detail : '実験を実行できませんでした。');
      const nextResult = body as Result;
      const run: Run = { id: body.id, createdAt: body.createdAt, params: body.params || { ...activeParams }, result: nextResult };
      const nextRuns = [run, ...runs.filter(item => item.id !== run.id)].slice(0, 30);
      try { localStorage.setItem(historyKey, JSON.stringify(nextRuns)); } catch { /* SQLite remains the source of truth. */ }
      setRuns(nextRuns); setResult(nextResult); setResultParams(run.params); setSelectedRun(run.id);
      if (body.history_persisted === false) setError('実験は完了しましたが、SQLiteへ履歴を保存できませんでした。このブラウザー内の履歴には残しています。');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '通信に失敗しました。APIが起動しているか確認してください。');
    } finally { setRunning(false); }
  }

  function openRun(run: Run) {
    setSelectedRun(run.id); setParams(run.params); setResultParams(run.params); setResult(run.result); navigate('experiment');
  }

  const screenTitle = { overview: 'OVERVIEW', experiment: 'EXPERIMENT', recovery: 'RECOVERY & RETRIES', history: 'RUN HISTORY', design: 'DESIGN GUIDE' }[screen];

  return <div className="app-shell">
    <aside className={`sidebar ${menuOpen ? 'open' : ''}`}>
      <a className="brand" href="#top" onClick={e => { e.preventDefault(); navigate('overview'); }}>
        <span className="brand-icon"><i /><i /><i /></span><span>resilience<span className="brand-light">lab</span><small>TRAFFIC & FAILURE PLAYGROUND</small></span>
      </a>
      <div className="nav-caption">WORKSPACE</div>
      <nav className="side-nav" aria-label="メインメニュー">
        <NavItem active={screen === 'overview'} icon="▦" label="ダッシュボード" onClick={() => navigate('overview')} />
        <NavItem active={screen === 'experiment'} icon="◈" label="負荷実験" onClick={() => navigate('experiment')} live />
        <NavItem active={screen === 'recovery'} icon="↻" label="復旧・再試行" onClick={() => navigate('recovery')} />
        <NavItem active={screen === 'history'} icon="◷" label="実行履歴" onClick={() => navigate('history')} badge={runs.length ? String(runs.length) : undefined} />
        <NavItem active={screen === 'design'} icon="⌘" label="設計ガイド" onClick={() => navigate('design')} />
      </nav>
      <div className="sidebar-spacer" />
      <div className="environment"><span className="environment-dot" /><div><b>SAFE DEMO</b><small>外部DBへの接続なし</small></div></div>
      <div className="side-foot">RESILIENCE LAB <span>·</span> v2.0</div>
    </aside>

    <main className="main" id="top">
      <header className="topbar"><div className="breadcrumb"><span>PLAYGROUND</span><b>/</b>{screenTitle}</div><div className="topbar-right"><span className="safe-label"><i>✓</i>安全なシミュレーション</span><button className="menu-button" onClick={() => setMenuOpen(value => !value)} aria-label="メニューを開閉">☰</button><span className="user-mark">RL</span></div></header>
      <div className="content">
        <Routes>
          <Route path="/" element={<Overview latest={latest} runsCount={runs.length} onStart={() => navigate('experiment')} onRecovery={() => navigate('recovery')} onHistory={() => navigate('history')} onOpenRun={openRun} />} />
          <Route path="/experiment" element={<ExperimentScreen params={params} update={update} result={result} resultParams={resultParams || params} running={running} error={error} onRun={execute} selectedRun={selectedRun} />} />
          <Route path="/recovery" element={<RecoveryScreen result={result} params={resultParams || params} running={running} error={error} onRun={execute} />} />
          <Route path="/history" element={<HistoryScreen runs={runs} onOpen={openRun} onClear={() => { void fetch('/api/experiments/history', { method: 'DELETE', headers: { 'X-Lab-Session': getSessionId() } }); setRuns([]); localStorage.removeItem(historyKey); }} />} />
          <Route path="/design" element={<DesignScreen onStart={() => navigate('experiment')} />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
        <footer><span>RESILIENCE LAB <b>·</b> HIGH TRAFFIC PLAYGROUND</span><span>Build for failure. Learn from signals.</span></footer>
      </div>
    </main>
  </div>;
}

function NavItem({ active, icon, label, onClick, live, badge }: { active: boolean; icon: string; label: string; onClick: () => void; live?: boolean; badge?: string }) {
  return <button className={`nav-link ${active ? 'active' : ''}`} onClick={onClick}><span>{icon}</span>{label}{live && <b className="nav-live" />}{badge && <em className="nav-count">{badge}</em>}</button>;
}

function Eyebrow({ children }: { children: ReactNode }) { return <div className="eyebrow"><span className="eyebrow-mark">✳</span>{children}</div>; }

function Overview({ latest, runsCount, onStart, onRecovery, onHistory, onOpenRun }: { latest?: Run; runsCount: number; onStart: () => void; onRecovery: () => void; onHistory: () => void; onOpenRun: (run: Run) => void }) {
  return <>
    <section className="intro"><div><Eyebrow>HIGH TRAFFIC · RESILIENCE ENGINEERING</Eyebrow><h1>負荷をかけて、<br /><em>強さを確かめる。</em></h1><p>予約リクエストが一気に押し寄せたら、どう守る？<br />並列数と障害を変えて、設計のふるまいを観察しよう。</p><button className="jump-link" onClick={onStart}>負荷実験をはじめる <span>→</span></button></div><HeroVisual /></section>
    <div className="overview-row"><div><Eyebrow>YOUR WORKSPACE</Eyebrow><h2>耐障害性の実験を、ひとつの場所に。</h2></div><div className="overview-copy">設定 → 実行 → 結果の比較<br /><b>履歴はブラウザー別に保存</b></div></div>
    <section className="overview-cards">
      <button className="overview-card primary-overview" onClick={onStart}><span className="overview-card-icon">◈</span><span className="overview-card-label">CORE EXPERIMENT</span><b>予約負荷シミュレーション</b><p>10〜100並列の負荷と障害を設定して、守り方を比較。</p><span className="overview-card-action">実験画面へ <i>→</i></span></button>
      <button className="overview-card" onClick={onHistory}><span className="overview-card-icon history-icon">◷</span><span className="overview-card-label">RECENT ACTIVITY</span><b>実行履歴</b><p>{runsCount ? `過去の実験 ${runsCount} 件を確認できます。` : '実行結果を保存し、条件と指標をあとから確認。'}</p><span className="overview-card-action">履歴を見る <i>→</i></span></button>
      <button className="overview-card" onClick={onRecovery}><span className="overview-card-icon recovery-icon">↻</span><span className="overview-card-label">RECOVERY PLAYBOOK</span><b>復旧・再試行</b><p>スパイクや瞬断のプリセットでバックオフ動作を再現。</p><span className="overview-card-action">プリセットを試す <i>→</i></span></button>
    </section>
    <section className="overview-lower"><div className="quick-guide"><div className="quick-guide-heading"><span>START HERE</span><b>実験の進め方</b></div><div className="guide-steps"><div><i>1</i><span><b>条件を決める</b><small>並列数・枠数・障害を設定</small></span></div><div><i>2</i><span><b>実験を実行</b><small>並行処理の結果を集計</small></span></div><div><i>3</i><span><b>推移を読む</b><small>p95とエラー率を比較</small></span></div></div></div>
      {latest ? <button className="last-run" onClick={() => onOpenRun(latest)}><span className="last-run-head">LATEST RUN <i>↗</i></span><b>{latest.params.clients} 並列 · p95 {latest.result.p95_ms} ms</b><small>{new Date(latest.createdAt).toLocaleString('ja-JP')} · エラー率 {latest.result.error_rate}%</small></button> : <div className="last-run no-run"><span className="last-run-head">LATEST RUN</span><b>まだ実行履歴はありません</b><small>最初のシナリオを実行するとここに表示します。</small></div>}</section>
    <div className="safety-note"><span>✓</span><p><b>安全に試せます。</b> このラボは仮想クライアントとサンプル予約枠だけを使います。実データや外部サービスには接続しません。</p></div>
  </>;
}

function HeroVisual() { return <div className="intro-visual" aria-hidden="true"><div className="visual-ring ring-a" /><div className="visual-ring ring-b" /><div className="visual-core"><span>R</span><small>STAY AVAILABLE</small></div><div className="visual-node vn1" /><div className="visual-node vn2" /><div className="visual-node vn3" /><div className="visual-chip chip-one">traffic <b>↗ burst</b></div><div className="visual-chip chip-two">fallback <b>● ready</b></div></div>; }

function ExperimentScreen({ params, update, result, resultParams, running, error, onRun, selectedRun }: { params: Params; update: <K extends keyof Params>(key: K, value: Params[K]) => void; result: Result | null; resultParams: Params; running: boolean; error: string; onRun: () => void; selectedRun: string | null }) {
  return <>
    <div className="screen-heading"><div><Eyebrow>CORE EXPERIMENT · CONCURRENCY & FAILURE</Eyebrow><h1>予約負荷シミュレーション</h1><p>並列アクセスと障害注入を組み合わせて、システムの限界と保護動作を観察します。</p></div><span className="simulation-pill"><i /> ISOLATED SIMULATION</span></div>
    <section className="experiment-grid">
      <div className="panel controls-panel"><div className="panel-title"><span className="step-num">01</span><div><h3>負荷シナリオ</h3><p>条件を選んで実験を実行します。</p></div></div>
        <RangeControl label="同時リクエスト" value={params.clients} min={10} max={100} step={10} unit=" 並列" onChange={value => update('clients', value)} />
        <RangeControl label="予約枠の上限" value={params.capacity} min={10} max={100} step={5} unit=" 枠" onChange={value => update('capacity', value)} />
        <RangeControl label="通常の処理時間" value={params.base_latency_ms} min={0} max={300} step={10} unit=" ms" onChange={value => update('base_latency_ms', value)} />
        <div className="divider-label">CHAOS & PROTECTION</div>
        <Toggle label="遅延・429を注入" description="一部を遅延させ、HTTP 429を返す" checked={params.inject_429} onChange={value => update('inject_429', value)} />
        {params.inject_429 && <SelectControl label="注入する追加遅延" value={params.chaos_delay_ms} options={[[150,'150 ms'],[350,'350 ms'],[800,'800 ms'],[1500,'1,500 ms']]} onChange={value => update('chaos_delay_ms', value)} />}
        <Toggle label="自動バックオフ＆再試行" description="429・遅延タイムアウト後に段階的に再送" checked={params.auto_retry_enabled} onChange={value => update('auto_retry_enabled', value)} />
        {params.auto_retry_enabled && <><SelectControl label="最大再試行回数" value={params.max_retries} options={[[0,'0 回'],[1,'1 回'],[2,'2 回'],[3,'3 回'],[5,'5 回']]} onChange={value => update('max_retries', value)} /><SelectControl label="初期待機時間" value={params.base_backoff_ms} options={[[50,'50 ms'],[100,'100 ms'],[150,'150 ms'],[250,'250 ms'],[500,'500 ms']]} onChange={value => update('base_backoff_ms', value)} /><SelectControl label="最大バックオフ" value={params.max_backoff_ms} options={[[500,'500 ms'],[1200,'1,200 ms'],[1500,'1,500 ms'],[2500,'2,500 ms']]} onChange={value => update('max_backoff_ms', value)} /><SelectControl label="タイムアウト判定" value={params.timeout_ms} options={[[250,'250 ms'],[350,'350 ms'],[500,'500 ms'],[1000,'1,000 ms']]} onChange={value => update('timeout_ms', value)} /></>}
        <Toggle label="Token Bucket レート制限" description="バーストを受け、時間経過でトークンを補充" checked={params.rate_limit_enabled} onChange={value => update('rate_limit_enabled', value)} />
        {params.rate_limit_enabled && <><SelectControl label="毎秒の補充量" value={params.rate_limit} options={[[30,'30 tokens / sec'],[50,'50 tokens / sec'],[70,'70 tokens / sec'],[90,'90 tokens / sec']]} onChange={value => update('rate_limit', value)} /><SelectControl label="初期バースト容量" value={params.burst_capacity} options={[[10,'10 tokens'],[20,'20 tokens'],[40,'40 tokens'],[60,'60 tokens'],[80,'80 tokens']]} onChange={value => update('burst_capacity', value)} /></>}
        <Toggle label="冪等性キー" description="リトライによる二重予約を防ぐ" checked={params.idempotency_enabled} onChange={value => update('idempotency_enabled', value)} />
        <SelectControl label="リプレイする割合" value={params.duplicate_percent} options={[[0,'0% — なし'],[10,'10% — 標準'],[25,'25% — 高め'],[40,'40% — ストレス']]} onChange={value => update('duplicate_percent', value)} disabled={!params.idempotency_enabled} />
        <Toggle label="楽観ロック" description="version照合で競合更新を検出" checked={params.optimistic_lock} onChange={value => update('optimistic_lock', value)} />
        <Toggle label="グレースフルデグラデーション" description="重い処理を切り離し受付を継続" checked={params.graceful_degradation} onChange={value => update('graceful_degradation', value)} />
        {params.graceful_degradation && <SelectControl label="重い処理の同時実行枠" value={params.heavy_slots} options={[[4,'4 枠'],[8,'8 枠'],[16,'16 枠'],[32,'32 枠']]} onChange={value => update('heavy_slots', value)} />}
        <button className="run-button" onClick={onRun} disabled={running}>{running ? '実験を実行中…' : '実験を実行'} <span>{running ? '↻' : '→'}</span></button>
        {error && <p className="form-error" role="alert">{error}</p>}
      </div>
      <div className="panel output-panel"><div className="output-head"><div className="panel-title"><span className="step-num">02</span><div><h3>実行結果</h3><p>p95とエラー率の推移を表示します。</p></div></div><span className={`run-state ${result ? 'done' : ''}`}>{running ? 'RUNNING' : result ? (selectedRun ? 'SAVED RUN' : 'COMPLETE') : 'READY'}</span></div>
        {result ? <ResultView result={result} params={resultParams} /> : <div className="empty-state"><div className="empty-mark">◈</div><b>シナリオを実行すると、ここに結果が表示されます</b><p>まずはデフォルト設定のまま試してみましょう。</p><div className="mini-hints"><span>同時 50 リクエスト</span><span>予約枠 35</span><span>保護機能 ON</span></div></div>}
      </div>
    </section>
  </>;
}

function RangeControl({ label, value, min, max, step, unit, onChange }: { label: string; value: number; min: number; max: number; step: number; unit: string; onChange: (value: number) => void }) {
  return <div className="input-block"><div className="label-row"><label>{label}</label><output>{value}{unit}</output></div><input aria-label={label} type="range" min={min} max={max} step={step} value={value} onChange={event => onChange(+event.target.value)} /><div className="range-labels"><span>{min}{unit}</span><span>{max}{unit}</span></div></div>;
}
function Toggle({ label, description, checked, onChange }: { label: string; description: string; checked: boolean; onChange: (value: boolean) => void }) {
  return <label className="switch-row"><span><b>{label}</b><small>{description}</small></span><input type="checkbox" checked={checked} onChange={event => onChange(event.target.checked)} /><i className="switch" /></label>;
}
function SelectControl({ label, value, options, onChange, disabled = false }: { label: string; value: number; options: [number, string][]; onChange: (value: number) => void; disabled?: boolean }) {
  return <div className={`sub-control ${disabled ? 'disabled' : ''}`}><label>{label}</label><select value={value} disabled={disabled} onChange={event => onChange(+event.target.value)}>{options.map(([option, text]) => <option key={option} value={option}>{text}</option>)}</select></div>;
}

function ResultView({ result, params }: { result: Result; params: Params }) {
  const rateReplays = result.retry_log.filter(event => event.status === '429').length;
  const timeoutReplays = result.retry_log.filter(event => event.status === '504').length;
  const recoveredClients = new Set(result.retry_log.filter(event => event.result === 'recovered').map(event => event.client_id)).size;
  const metrics = [
    ['予約成功', result.success, '件', 'good'], ['競合 / 満枠', result.conflict, '件', 'warn'],
    ['HTTP 429 / 504', result.rate_limited + result.chaos_429 + rateReplays + timeoutReplays, '件', 'alert'], ['受付継続', result.degraded_accepted, '件', 'info'],
    ['p95 レイテンシ', result.p95_ms, 'ms', 'good'], ['最終エラー率', result.error_rate, '%', 'alert'],
    ['試行エラー率', result.attempt_error_rate, '%', 'warn'], ['バックオフ再試行', result.retries, '回', 'info'],
    ['冪等リプレイ', result.duplicate_hits, '件', 'info'], ['楽観ロック再試行', result.optimistic_retries, '回', 'warn'],
  ] as const;
  const readout = recoveredClients > 0
    ? { title: `${recoveredClients} クライアントが再試行で回復`, body: `429またはタイムアウトを検出して指数バックオフを適用。初回エラー率 ${result.attempt_error_rate}% に対し、最終エラー率は ${result.error_rate}% です。` }
    : params.graceful_degradation && result.degraded_accepted > 0
    ? { title: '過負荷時も受付を継続', body: `重い処理は ${result.heavy_processed} 件に絞り、${result.degraded_accepted} 件は受付状態で返しました。処理を受付から分離すると、スパイク中も入口が詰まりにくくなります。` }
    : result.rate_limited + result.chaos_429 > 0
      ? { title: 'レート制限でバーストを抑制', body: `HTTP 429 が ${result.rate_limited + result.chaos_429} 件発生。p95とエラー率の山を見ながら、制限値とリトライ方針を調整できます。` }
      : result.optimistic_conflicts > 0
        ? { title: 'version照合で競合を検出', body: `楽観ロックの競合を ${result.optimistic_conflicts} 回検出し、${result.optimistic_retries} 回再試行しました。予約枠を超える更新は確定しません。` }
        : { title: '予約枠を超えずに処理', body: `同時 ${result.clients} リクエストに対して ${result.success} 件を確定。保護応答を合わせて容量設計を見直せます。` };
  return <div className="result-content"><div className="metric-grid">{metrics.map(([label, value, unit, color]) => <div className="metric-card" key={label}><span>{label}</span><div><b>{num(value)}</b><small>{unit}</small></div><i className={`metric-accent ${color}`} /></div>)}</div>
    <TrendChart points={result.timeline} elapsed={result.elapsed_ms} />
    <div className="readout"><span className="readout-icon">✳</span><div><b>{readout.title}</b><p>{readout.body}</p></div></div>
    <div className="trace"><div className="trace-head"><b>RUN TRACE</b><span>{result.elapsed_ms} ms · {result.clients} virtual clients</span></div>
      <TraceRow label="OPTIMISTIC LOCK" detail={`${result.optimistic_conflicts} conflicts · ${result.optimistic_retries} retries`} signal={result.optimistic_conflicts > 0} />
      <TraceRow label="AUTO BACKOFF" detail={`${result.retries} retries · ${result.attempt_error_rate}% attempt error rate`} signal={result.retries > 0} />
      <TraceRow label="IDEMPOTENCY" detail={`${params.idempotency_enabled ? result.duplicate_hits : 0} duplicate replays suppressed`} />
      <TraceRow label="FAIL-SAFE" detail={`${result.heavy_processed} heavy · ${result.degraded_accepted} accepted`} signal={result.degraded_accepted > 0} />
      <TraceRow label="RATE / CHAOS" detail={`${result.rate_limited + rateReplays} rate-limit · ${result.chaos_429 + timeoutReplays} transient`} signal={result.rate_limited + result.chaos_429 + rateReplays + timeoutReplays > 0} />
    </div>
  </div>;
}
function TraceRow({ label, detail, signal = false }: { label: string; detail: string; signal?: boolean }) { return <div className="trace-row"><code>{label}</code><span>{detail}</span><span className={`trace-badge ${signal ? 'warn' : ''}`}>{signal ? 'SIGNAL' : 'OK'}</span></div>; }

function RecoveryScreen({ result, params, running, error, onRun }: { result: Result | null; params: Params; running: boolean; error: string; onRun: (params: Params) => void }) {
  const recovered = result ? new Set(result.retry_log.filter(event => event.result === 'recovered').map(event => event.client_id)).size : 0;
  return <>
    <div className="screen-heading"><div><Eyebrow>RECOVERY PLAYBOOK · BACKOFF & RETRIES</Eyebrow><h1>復旧・再試行ラボ</h1><p>一時的な429や遅延を、指数バックオフと上限付き再試行で吸収する流れを確認します。</p></div><span className="simulation-pill"><i /> LIGHTWEIGHT REPLAY</span></div>
    <div className="preset-heading"><div><span className="step-num">01</span><b>実験プリセット</b></div><small>選ぶと設定を反映してすぐ実行します。</small></div>
    <div className="preset-grid">{(Object.entries(presets) as ['spike' | 'intermittent', typeof presets['spike']][]).map(([key, preset]) => <article className={`preset-card ${key}`} key={key}>
      <div className="preset-card-top"><span>{key === 'spike' ? 'TRAFFIC BURST' : 'TRANSIENT FAILURE'}</span><i>{key === 'spike' ? '↗' : '↻'}</i></div><h2>{preset.title}</h2><p>{preset.summary}</p>
      <div className="preset-specs"><span>{preset.params.clients} 並列</span><span>{preset.params.inject_429 ? `${preset.params.chaos_delay_ms}ms + 429` : `${preset.params.burst_capacity} burst tokens`}</span><span>retry {preset.params.max_retries}x</span></div>
      <button className="preset-run" disabled={running} onClick={() => onRun(preset.params)}>{running ? '実行中…' : 'このプリセットを実行'} <b>→</b></button>
    </article>)}</div>

    <div className="recovery-principles"><div><span>01</span><b>Retry-Afterを待つ</b><p>429直後の再送集中を避け、トークン補充を待ちます。</p></div><div><span>02</span><b>指数バックオフ + jitter</b><p>待機を段階的に伸ばし、複数クライアントの再送を分散。</p></div><div><span>03</span><b>上限で打ち切る</b><p>回復しない依存先へ無限に負荷をかけません。</p></div></div>

    {error && <p className="form-error recovery-error" role="alert">{error}</p>}
    {result ? <section className="panel recovery-results"><div className="recovery-results-head"><div><Eyebrow>RECOVERY SIGNALS</Eyebrow><h2>再試行の結果</h2></div><button className="quiet-button" onClick={() => downloadEvidence(result, params)}>結果JSONを保存 ↓</button></div>
      <div className="recovery-metrics"><div><span>再試行回数</span><b>{result.retries}</b></div><div><span>回復したクライアント</span><b>{recovered}</b></div><div><span>試行エラー率</span><b>{result.attempt_error_rate}%</b></div><div><span>最終エラー率</span><b>{result.error_rate}%</b></div><div><span>p95</span><b>{result.p95_ms}<small> ms</small></b></div></div>
      <TrendChart points={result.timeline} elapsed={result.elapsed_ms} />
      <RetryLog events={result.retry_log} idempotencyEnabled={params.idempotency_enabled} />
    </section> : <div className="recovery-empty"><div className="empty-mark">↻</div><b>プリセットを実行すると、復旧ログが表示されます</b><p>瞬断・遅延を選ぶと429 / 504後の再送を確認できます。</p></div>}
    <section className="ci-evidence"><div><Eyebrow>LOCAL / CI · HTTP LOAD EVIDENCE</Eyebrow><h2>公開デモと実HTTP負荷の結果を分ける</h2><p>公開画面は100仮想クライアントまでの軽量な再現です。実際の同時HTTP接続を計測するときはk6を使い、JSONサマリーを保存できます。</p><code>k6 run --summary-export=reports/k6-summary.json scripts/k6-resilience.js</code></div><span className="ci-badge">100 VUs</span></section>
  </>;
}

function RetryLog({ events, idempotencyEnabled }: { events: RetryEvent[]; idempotencyEnabled: boolean }) {
  const recent = [...events].reverse().slice(0, 50);
  return <div className="retry-log"><div className="retry-log-head"><div><h3>自動バックオフ・再試行ログ</h3><p>発生順の直近50件 · {idempotencyEnabled ? 'client単位で同じ冪等キーを再利用' : '冪等性キーOFF · retryは新規操作として扱う'}</p></div><span>{events.length} EVENTS</span></div>
    {recent.length ? <div className="retry-table-wrap"><table className="retry-table"><thead><tr><th>経過</th><th>client</th><th>試行</th><th>トリガー</th><th>HTTP</th><th>Retry-After</th><th>待機</th><th>最終状態</th></tr></thead><tbody>{recent.map((event, index) => <tr key={`${event.client_id}-${event.attempt}-${index}`}><td>{Math.round(event.at_ms)} ms</td><td>#{event.client_id}</td><td>{event.attempt}</td><td>{event.trigger === 'rate_limit' ? 'Token Bucket' : event.trigger === 'chaos' ? 'Chaos 429' : 'Timeout'}</td><td><b className="http-status">{event.status}</b></td><td>{event.retry_after_ms ? `${event.retry_after_ms} ms` : '—'}</td><td>{event.backoff_ms} ms</td><td><span className={`retry-outcome ${event.result}`}>{event.result === 'recovered' ? `回復 · ${event.final_status}` : event.result === 'exhausted' ? `上限 · ${event.final_status}` : '停止'}</span></td></tr>)}</tbody></table></div> : <div className="retry-log-empty">この実行では再試行は発生しませんでした。</div>}
  </div>;
}

function downloadEvidence(result: Result, params: Params) {
  const blob = new Blob([JSON.stringify({ app: 'Resilience Lab', exported_at: new Date().toISOString(), params, result }, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob); const link = document.createElement('a');
  link.href = url; link.download = `resilience-run-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
  link.click(); URL.revokeObjectURL(url);
}

function TrendChart({ points, elapsed }: { points: Point[]; elapsed: number }) {
  const chart = useMemo(() => {
    const left = 38, right = 590, top = 15, bottom = 160;
    const maxP95 = Math.max(100, ...points.map(point => point.p95_ms)) * 1.15;
    const maxError = Math.max(10, ...points.map(point => point.error_rate)) * 1.15;
    const x = (index: number) => points.length < 2 ? (left + right) / 2 : left + index * (right - left) / (points.length - 1);
    const yP = (value: number) => bottom - value / maxP95 * (bottom - top);
    const yE = (value: number) => bottom - value / maxError * (bottom - top);
    return { left, right, top, bottom, maxP95, maxError, x, yP, yE };
  }, [points]);
  return <div className="chart-card"><div className="chart-title"><div><b>システムのふるまい</b><small>100ms区間ごとのp95とエラー率</small></div><div className="legend"><span><i className="legend-p95" />p95 ms</span><span><i className="legend-error" />エラー率 %</span></div></div>
    <div className="chart-wrap"><svg viewBox="0 0 620 190" role="img" aria-label="p95レイテンシとエラー率の推移">
      {[0, 1, 2, 3].map(index => { const y = chart.top + index * (chart.bottom - chart.top) / 3; return <g key={index}><line className="chart-grid" x1={chart.left} y1={y} x2={chart.right} y2={y} /><text className="chart-label" x="2" y={y + 3}>{Math.round(chart.maxP95 * (3 - index) / 3)}</text><text className="chart-label" x="594" y={y + 3}>{Math.round(chart.maxError * (3 - index) / 3)}%</text></g>; })}
      {points.length > 0 && <><path className="chart-line-p95" d={points.map((point, index) => `${index ? 'L' : 'M'} ${chart.x(index)} ${chart.yP(point.p95_ms)}`).join(' ')} /><path className="chart-line-error" d={points.map((point, index) => `${index ? 'L' : 'M'} ${chart.x(index)} ${chart.yE(point.error_rate)}`).join(' ')} />{points.map((point, index) => <g key={`${point.t_ms}-${index}`}><circle className="chart-dot-p95" cx={chart.x(index)} cy={chart.yP(point.p95_ms)} r="2.7"><title>p95 {point.p95_ms} ms</title></circle><circle className="chart-dot-error" cx={chart.x(index)} cy={chart.yE(point.error_rate)} r="2.5"><title>エラー率 {point.error_rate}%</title></circle></g>)}</>}
    </svg></div><div className="chart-axis"><span>実行開始</span><span>{Math.round(elapsed)} ms</span></div>
  </div>;
}

function HistoryScreen({ runs, onOpen, onClear }: { runs: Run[]; onOpen: (run: Run) => void; onClear: () => void }) {
  return <><div className="screen-heading"><div><Eyebrow>SESSION RUNS · THIS BROWSER</Eyebrow><h1>実行履歴</h1><p>このブラウザー用の履歴を最大30件表示します。結果はSQLite WALに保存しています。</p></div>{runs.length > 0 && <button className="quiet-button" onClick={onClear}>履歴を削除</button>}</div>
    {runs.length ? <div className="history-list">{runs.map((run, index) => <button className="history-item" key={run.id} onClick={() => onOpen(run)}><span className="history-ordinal">{String(index + 1).padStart(2, '0')}</span><span className="history-main"><b>{run.params.clients} 並列 · 予約枠 {run.params.capacity}</b><small>{new Date(run.createdAt).toLocaleString('ja-JP')} · {run.params.inject_429 ? 'Chaos ON' : 'Chaos OFF'} · {run.params.graceful_degradation ? 'Fail-safe ON' : 'Fail-safe OFF'}</small></span><span className="history-result"><b>p95 {run.result.p95_ms} ms</b><small>エラー率 {run.result.error_rate}%</small></span><span className="history-arrow">→</span></button>)}</div> : <div className="history-empty"><div className="empty-mark">◷</div><b>まだ実行履歴はありません</b><p>実験を実行すると、条件と結果がここに保存されます。</p></div>}
  </>;
}

function DesignScreen({ onStart }: { onStart: () => void }) {
  return <><div className="screen-heading"><div><Eyebrow>ENGINEERING NOTES · TRADE-OFFS</Eyebrow><h1>設計ガイド</h1><p>実験で動かしている保護策と、実サービスに組み込むときの考え方。</p></div></div>
    <div className="design-intro"><span className="design-intro-icon">⌘</span><div><b>ひとつの指標だけで強さは判断できない。</b><p>成功数・p95・エラー率・受付継続数を合わせて見て、ユーザーへの影響と容量の使い方を読みます。</p></div></div>
    <div className="design-detail-grid">
      <DesignDetail number="01" code="DUPLICATE SAFETY" title="冪等性キー" icon="⌁" tone="mint" what="クライアントがタイムアウト後に同じ操作を再送しても、同じキーには同じ結果を返します。" observe="リプレイ件数と予約成功数を比較。キーをOFFにしたケースと挙動を比べます。" tradeoff="キーの保存期間、キー衝突、結果データの保持コストを決める必要があります。" />
      <DesignDetail number="02" code="OPTIMISTIC CONCURRENCY" title="楽観ロック" icon="⇄" tone="blue" what="読み取ったversionと更新時のversionを比べ、先に更新されていたら競合として再試行します。" observe="version競合と再試行回数が増える条件を探し、枠数と並列数を調整します。" tradeoff="競合が非常に多い場合は再試行が増えます。バックオフと再試行上限が必要です。" />
      <DesignDetail number="03" code="TOKEN BUCKET" title="Token Bucket レート制限" icon="⏱" tone="amber" what="初期トークンで短いバーストを受け、時間経過でトークンを補充して定常レートを制御します。" observe="初期容量と毎秒の補充量を別々に変え、429・p95・エラー率を見ます。" tradeoff="これは実験ごとのインメモリ制御です。本番の複数インスタンスでは共有ストアなどを使います。" />
      <DesignDetail number="04" code="GRACEFUL DEGRADATION" title="受付と重い処理を分離" icon="↗" tone="green" what="重い処理の同時実行枠を絞り、枠が埋まっても受付側は応答を返します。" observe="heavy処理件数とaccepted件数を見て、入口の可用性と処理遅延を分けて考えます。" tradeoff="このデモは永続キューを持ちません。本番ではキューの耐久性、再処理、順序、滞留監視が必要です。" />
    </div>
    <div className="architecture-panel"><div><Eyebrow>IMPLEMENTATION BOUNDARY</Eyebrow><h2>このデモの構成</h2></div><div className="architecture-flow"><span>React + TypeScript</span><i>→</i><span>React Router + Vite</span><i>→</i><span>FastAPI</span><i>→</i><span>async simulation</span><i>→</i><span>SQLite WAL history</span></div><p>仮想予約枠・Token Bucket・並行カウンタは実験中だけメモリ上で動き、結果と設定をSQLite WALに保存します。実予約DB・決済・外部サービスには接続しません。</p></div>
    <button className="run-button design-cta" onClick={onStart}>実験画面で試す <span>→</span></button>
  </>;
}
function DesignDetail({ number, code, title, icon, tone, what, observe, tradeoff }: { number: string; code: string; title: string; icon: string; tone: string; what: string; observe: string; tradeoff: string }) {
  return <article className="design-detail"><div className={`design-icon ${tone}`}>{icon}</div><div className="design-index">{number} / {code}</div><h2>{title}</h2><div className="detail-copy"><b>しくみ</b><p>{what}</p></div><div className="detail-copy"><b>実験で見る</b><p>{observe}</p></div><div className="detail-copy tradeoff"><b>トレードオフ</b><p>{tradeoff}</p></div></article>;
}
