import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { QRCodeSVG } from 'qrcode.react';

type Screen = 'overview' | 'experiment' | 'recovery' | 'history' | 'design';
type LoadPattern = 'spike' | 'ramp_up';
type RunMode = 'ab' | 'single';
type PresetId = 'light' | 'crowd' | 'limit' | 'custom';

type Params = {
  clients: number;
  capacity: number;
  base_latency_ms: number;
  chaos_delay_ms: number;
  inject_429: boolean;
  rate_limit_enabled: boolean;
  rate_limit: number;
  burst_capacity: number;
  idempotency_enabled: boolean;
  duplicate_percent: number;
  optimistic_lock: boolean;
  graceful_degradation: boolean;
  heavy_slots: number;
  auto_retry_enabled: boolean;
  max_retries: number;
  base_backoff_ms: number;
  max_backoff_ms: number;
  timeout_ms: number;
  load_pattern: LoadPattern;
};

type Point = { t_ms: number; requests: number; p95_ms: number; error_rate: number };
type RetryEvent = {
  client_id: number;
  attempt: number;
  trigger: string;
  status: string;
  retry_after_ms: number;
  attempt_latency_ms: number;
  at_ms: number;
  backoff_ms: number;
  result: string;
  final_status: string;
};
type Diagnosis = {
  code: string;
  label: string;
  severity: 'good' | 'info' | 'warn' | 'alert';
  summary: string;
  next_action_label: string;
  next_action_route: string;
};
type Comparison = {
  p95_delta_ms: number;
  error_rate_delta: number;
  double_booking_diff: number;
  success_diff: number;
  degraded_gain: number;
  throughput_diff: number;
  headline: string;
};
type Snapshot = {
  before_params: Params;
  after_params: Params;
  before_remaining: number;
  after_remaining: number;
};

type Result = {
  clients: number;
  capacity: number;
  remaining: number;
  success: number;
  conflict: number;
  rate_limited: number;
  chaos_429: number;
  timeout_errors?: number;
  degraded_accepted: number;
  heavy_processed: number;
  duplicate_hits: number;
  duplicate_accepted?: number;
  double_booking_prevented?: number;
  replayed_requests?: number;
  retries: number;
  optimistic_retries: number;
  optimistic_conflicts: number;
  p95_ms: number;
  error_rate: number;
  attempt_error_rate: number;
  throughput_rps?: number;
  queue_wait_avg_ms?: number;
  queue_wait_p95_ms?: number;
  elapsed_ms: number;
  load_pattern?: LoadPattern;
  timeline: Point[];
  retry_log: RetryEvent[];
  diagnosis?: Diagnosis;
  mode?: RunMode;
  baseline?: Result;
  protected?: Result;
  comparison?: Comparison;
  snapshot?: Snapshot;
  note: string;
};
type Run = { id: string; createdAt: string; params: Params; result: Result };

const initialParams: Params = {
  clients: 50,
  capacity: 35,
  base_latency_ms: 30,
  chaos_delay_ms: 350,
  inject_429: false,
  rate_limit_enabled: true,
  rate_limit: 70,
  burst_capacity: 40,
  idempotency_enabled: true,
  duplicate_percent: 10,
  optimistic_lock: true,
  graceful_degradation: true,
  heavy_slots: 8,
  auto_retry_enabled: true,
  max_retries: 2,
  base_backoff_ms: 100,
  max_backoff_ms: 1200,
  timeout_ms: 500,
  load_pattern: 'spike',
};

const experimentPresets: Array<{
  id: Exclude<PresetId, 'custom'>;
  tag: string;
  title: string;
  summary: string;
  specs: string[];
  params: Params;
}> = [
  {
    id: 'light',
    tag: 'QUICK CHECK',
    title: '軽め確認',
    summary: '20並列・短時間で基本動作と保護OFF/ONの差を手早く確認します。',
    specs: ['20 並列', '枠 15', '約1〜3秒'],
    params: {
      ...initialParams,
      clients: 20,
      capacity: 15,
      base_latency_ms: 20,
      inject_429: false,
      duplicate_percent: 15,
      rate_limit: 50,
      burst_capacity: 20,
      heavy_slots: 8,
      timeout_ms: 500,
      load_pattern: 'spike',
    },
  },
  {
    id: 'crowd',
    tag: 'RECOMMENDED',
    title: '混雑スパイク',
    summary: '50並列が35枠へ集中。重複吸収・競合ブロック・受付継続を観察します。',
    specs: ['50 並列', '枠 35', '重複 10%'],
    params: {
      ...initialParams,
      clients: 50,
      capacity: 35,
      base_latency_ms: 30,
      inject_429: false,
      duplicate_percent: 10,
      rate_limit: 70,
      burst_capacity: 40,
      heavy_slots: 8,
      timeout_ms: 500,
      load_pattern: 'spike',
    },
  },
  {
    id: 'limit',
    tag: 'STRESS BURST',
    title: '限界テスト',
    summary: '100並列＋429/遅延注入のバースト条件で耐性とバックオフ復旧を検証します。',
    specs: ['100 並列', '枠 60', 'Chaos ON'],
    params: {
      ...initialParams,
      clients: 100,
      capacity: 60,
      base_latency_ms: 30,
      inject_429: true,
      chaos_delay_ms: 350,
      duplicate_percent: 25,
      rate_limit: 70,
      burst_capacity: 40,
      heavy_slots: 8,
      max_retries: 2,
      base_backoff_ms: 100,
      max_backoff_ms: 1200,
      timeout_ms: 500,
      load_pattern: 'spike',
    },
  },
];

const recoveryPresets: Record<'spike' | 'intermittent', { title: string; summary: string; params: Params }> = {
  spike: {
    title: 'スパイク集中',
    summary: '100並列の短時間集中。Token Bucketと重い処理枠で受付を守ります。',
    params: {
      ...initialParams,
      clients: 100,
      capacity: 60,
      rate_limit: 80,
      burst_capacity: 45,
      duplicate_percent: 15,
      graceful_degradation: true,
      heavy_slots: 8,
      auto_retry_enabled: true,
      max_retries: 2,
      base_backoff_ms: 100,
      timeout_ms: 600,
      load_pattern: 'spike',
    },
  },
  intermittent: {
    title: '瞬断・遅延',
    summary: '一部リクエストへ429と800ms遅延を注入。タイムアウト後の復旧を観察します。',
    params: {
      ...initialParams,
      clients: 60,
      capacity: 45,
      base_latency_ms: 40,
      inject_429: true,
      chaos_delay_ms: 800,
      rate_limit: 90,
      burst_capacity: 70,
      duplicate_percent: 10,
      graceful_degradation: true,
      heavy_slots: 12,
      auto_retry_enabled: true,
      max_retries: 3,
      base_backoff_ms: 150,
      max_backoff_ms: 1500,
      timeout_ms: 350,
      load_pattern: 'spike',
    },
  },
};

const historyKey = 'resilience-lab-runs-v3';
const sessionKey = 'resilience-lab-session-v1';

function getSessionId() {
  let id = localStorage.getItem(sessionKey);
  if (!id) {
    id = crypto.randomUUID();
    localStorage.setItem(sessionKey, id);
  }
  return id;
}

const normalizeParams = (raw?: Partial<Params>): Params => ({ ...initialParams, ...raw });

const readHistory = (): Run[] => {
  try {
    const parsed = JSON.parse(localStorage.getItem(historyKey) || '[]') as Run[];
    return parsed.map(run => ({ ...run, params: normalizeParams(run.params) }));
  } catch {
    return [];
  }
};

const num = (value: number) => new Intl.NumberFormat('ja-JP').format(value);
const signedNum = (value: number, unit = '') => `${value > 0 ? '+' : ''}${num(value)}${unit}`;

function getFallbackDiagnosis(result: Result, params: Params): Diagnosis {
  if (result.diagnosis) return result.diagnosis;
  const total429 = result.rate_limited + result.chaos_429;
  const dupAccepted = result.duplicate_accepted ?? 0;
  const timeouts = result.timeout_errors ?? 0;
  if (dupAccepted > 0) {
    return {
      code: 'duplicate_risk',
      label: '二重予約リスク検知',
      severity: 'alert',
      summary: `冪等性キーOFFのため重複 ${dupAccepted} 件が通過しました。`,
      next_action_label: '設計ガイドで冪等性キーを確認',
      next_action_route: '/design',
    };
  }
  if (total429 > 0 || result.retries > 0) {
    return {
      code: 'retry_storm',
      label: '429再試行の連鎖',
      severity: result.error_rate < result.attempt_error_rate ? 'warn' : 'alert',
      summary: `429/遅延に対して ${result.retries} 回再試行し、最終エラー率は ${result.error_rate}% です。`,
      next_action_label: '復旧・再試行ラボでバックオフを見る',
      next_action_route: '/recovery',
    };
  }
  if (timeouts > 0) {
    return {
      code: 'timeout_pressure',
      label: '遅延タイムアウト発生',
      severity: 'alert',
      summary: `タイムアウト（${params.timeout_ms} ms）を超過した応答が ${timeouts} 件発生しました。`,
      next_action_label: '復旧・再試行ラボでタイムアウトを試す',
      next_action_route: '/recovery',
    };
  }
  if (result.degraded_accepted > 0) {
    return {
      code: 'degraded_stable',
      label: '受付継続で保護中',
      severity: 'info',
      summary: `重い処理枠の上限時に ${result.degraded_accepted} 件を受付状態（accepted）で保護しました。`,
      next_action_label: '設計ガイドでデグラデーションを確認',
      next_action_route: '/design',
    };
  }
  if (result.conflict > 0) {
    return {
      code: 'capacity_guard',
      label: '枠不足で正常拒否',
      severity: 'good',
      summary: `予約枠 ${result.capacity} に対して超過分 ${result.conflict} 件を 409 でブロックしました。`,
      next_action_label: '履歴で条件と差分を比較する',
      next_action_route: '/history',
    };
  }
  return {
    code: 'healthy',
    label: '安定処理',
    severity: 'good',
    summary: `同時 ${result.clients} リクエストを p95 ${result.p95_ms} ms・エラー率 ${result.error_rate}% で処理しました。`,
    next_action_label: '履歴で結果を振り返る',
    next_action_route: '/history',
  };
}

export default function App() {
  const location = useLocation();
  const routerNavigate = useNavigate();
  const screen: Screen =
    location.pathname === '/experiment'
      ? 'experiment'
      : location.pathname === '/recovery'
        ? 'recovery'
        : location.pathname === '/history'
          ? 'history'
          : location.pathname === '/design'
            ? 'design'
            : 'overview';

  const [params, setParams] = useState<Params>(initialParams);
  const [activePreset, setActivePreset] = useState<PresetId>('crowd');
  const [runMode, setRunMode] = useState<RunMode>('ab');
  const [result, setResult] = useState<Result | null>(null);
  const [resultParams, setResultParams] = useState<Params | null>(null);
  const [runs, setRuns] = useState<Run[]>(readHistory);
  const [selectedRun, setSelectedRun] = useState<string | null>(null);
  const [viewingSaved, setViewingSaved] = useState(false);
  const [running, setRunning] = useState(false);
  const [runPhase, setRunPhase] = useState(0);
  const [slowNotice, setSlowNotice] = useState(false);
  const [error, setError] = useState('');
  const [historyError, setHistoryError] = useState('');
  const [menuOpen, setMenuOpen] = useState(false);

  const latest = runs[0];
  const update = <K extends keyof Params>(key: K, value: Params[K]) => {
    setActivePreset('custom');
    setParams(current => {
      const next = { ...current, [key]: value };
      if (key === 'base_backoff_ms' && typeof value === 'number' && value > next.max_backoff_ms) {
        next.max_backoff_ms = value;
      }
      if (key === 'max_backoff_ms' && typeof value === 'number' && value < next.base_backoff_ms) {
        next.base_backoff_ms = value;
      }
      return next;
    });
  };

  const navigateRoute = (path: string) => {
    routerNavigate(path);
    setMenuOpen(false);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };
  const navigate = (next: Screen) =>
    navigateRoute({ overview: '/', experiment: '/experiment', recovery: '/recovery', history: '/history', design: '/design' }[next]);

  useEffect(() => {
    let current = true;
    fetch('/api/experiments/history?limit=30', { headers: { 'X-Lab-Session': getSessionId() } })
      .then(response => {
        if (!response.ok) throw new Error('履歴APIに接続できません');
        return response.json();
      })
      .then(body => {
        if (!current) return;
        const incoming = (body.runs as Run[]).map(run => ({ ...run, params: normalizeParams(run.params) }));
        const merged = new Map<string, Run>();
        for (const run of [...incoming, ...readHistory()]) merged.set(run.id, run);
        const serverRuns = [...merged.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 30);
        setRuns(serverRuns);
        try {
          localStorage.setItem(historyKey, JSON.stringify(serverRuns));
        } catch {
          /* Ignore storage quota issues. */
        }
      })
      .catch(() => {
        /* Keep the browser cache available if the API is offline. */
      });
    return () => {
      current = false;
    };
  }, []);

  useEffect(() => {
    if ((screen === 'experiment' || screen === 'recovery') && !result && latest) {
      setParams(latest.params);
      setResultParams(latest.params);
      setResult(latest.result);
      setSelectedRun(latest.id);
      setViewingSaved(true);
    }
  }, [screen, result, latest]);

  useEffect(() => {
    if (!running) {
      setSlowNotice(false);
      return;
    }
    setRunPhase(0);
    const t1 = window.setTimeout(() => setRunPhase(1), 350);
    const t2 = window.setTimeout(() => setRunPhase(2), 900);
    const t3 = window.setTimeout(() => setRunPhase(3), 1600);
    const slow = window.setTimeout(() => setSlowNotice(true), 3000);
    return () => {
      window.clearTimeout(t1);
      window.clearTimeout(t2);
      window.clearTimeout(t3);
      window.clearTimeout(slow);
    };
  }, [running]);

  async function execute(override?: Params, modeOverride?: RunMode) {
    const activeParams = normalizeParams(override || params);
    const activeMode = modeOverride || runMode;
    if (override) setParams(activeParams);
    setRunning(true);
    setError('');
    setViewingSaved(false);
    try {
      const endpoint = activeMode === 'ab' ? '/api/experiments/compare' : '/api/experiments/run';
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Lab-Session': getSessionId() },
        body: JSON.stringify(activeParams),
      });
      const body = await response.json();
      if (!response.ok) {
        throw new Error(typeof body.detail === 'string' ? body.detail : '実験を実行できませんでした。');
      }
      const nextResult = body as Result;
      const run: Run = {
        id: body.id,
        createdAt: body.createdAt,
        params: normalizeParams(body.params || activeParams),
        result: nextResult,
      };
      setRuns(prev => {
        const nextRuns = [run, ...prev.filter(item => item.id !== run.id)].slice(0, 30);
        try {
          localStorage.setItem(historyKey, JSON.stringify(nextRuns));
        } catch {
          /* SQLite remains the source of truth. */
        }
        return nextRuns;
      });
      setResult(nextResult);
      setResultParams(run.params);
      setSelectedRun(run.id);
      setViewingSaved(false);
      if (body.history_persisted === false) {
        setError('実験は完了しましたが、SQLiteへ履歴を保存できませんでした。このブラウザー内の履歴には残しています。');
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '通信に失敗しました。APIが起動しているか確認してください。');
    } finally {
      setRunning(false);
    }
  }

  function applyPreset(presetId: Exclude<PresetId, 'custom'>) {
    const found = experimentPresets.find(item => item.id === presetId);
    if (!found) return;
    setActivePreset(presetId);
    setParams({ ...found.params });
  }

  function openRun(run: Run) {
    setSelectedRun(run.id);
    setParams(normalizeParams(run.params));
    setResultParams(normalizeParams(run.params));
    setResult(run.result);
    setActivePreset('custom');
    setViewingSaved(true);
    if (run.result.mode === 'ab' || run.result.mode === 'single') {
      setRunMode(run.result.mode);
    }
    navigate('experiment');
  }

  function reloadParamsOnly(run: Run) {
    setParams(normalizeParams(run.params));
    setActivePreset('custom');
    if (run.result.mode === 'ab' || run.result.mode === 'single') {
      setRunMode(run.result.mode);
    }
    navigate('experiment');
  }

  async function clearHistory() {
    setHistoryError('');
    try {
      const response = await fetch('/api/experiments/history', {
        method: 'DELETE',
        headers: { 'X-Lab-Session': getSessionId() },
      });
      if (!response.ok) {
        throw new Error('サーバー側の履歴を削除できませんでした。少し待ってから再度お試しください。');
      }
      setRuns([]);
      localStorage.removeItem(historyKey);
    } catch (cause) {
      setHistoryError(cause instanceof Error ? cause.message : '履歴削除に失敗しました。APIの起動状態を確認してください。');
    }
  }

  const screenTitle = {
    overview: 'OVERVIEW',
    experiment: 'EXPERIMENT',
    recovery: 'RECOVERY & RETRIES',
    history: 'RUN HISTORY',
    design: 'DESIGN GUIDE',
  }[screen];

  return (
    <div className="app-shell">
      <aside className={`sidebar ${menuOpen ? 'open' : ''}`}>
        <a
          className="brand"
          href="#top"
          onClick={e => {
            e.preventDefault();
            navigate('overview');
          }}
        >
          <span className="brand-icon">
            <i />
            <i />
            <i />
          </span>
          <span>
            resilience<span className="brand-light">lab</span>
            <small>TRAFFIC & FAILURE PLAYGROUND</small>
          </span>
        </a>
        <div className="nav-caption">WORKSPACE</div>
        <nav className="side-nav" aria-label="メインメニュー">
          <NavItem active={screen === 'overview'} icon="▦" label="ダッシュボード" onClick={() => navigate('overview')} />
          <NavItem active={screen === 'experiment'} icon="◈" label="負荷実験" onClick={() => navigate('experiment')} live />
          <NavItem active={screen === 'recovery'} icon="↻" label="復旧・再試行" onClick={() => navigate('recovery')} />
          <NavItem
            active={screen === 'history'}
            icon="◷"
            label="実行履歴"
            onClick={() => navigate('history')}
            badge={runs.length ? String(runs.length) : undefined}
          />
          <NavItem active={screen === 'design'} icon="⌘" label="設計ガイド" onClick={() => navigate('design')} />
        </nav>
        <div className="sidebar-spacer" />
        <div className="environment">
          <span className="environment-dot" />
          <div>
            <b>SAFE DEMO</b>
            <small>外部DBへの接続なし</small>
          </div>
        </div>
        <div className="side-foot">
          RESILIENCE LAB <span>·</span> v2.1
        </div>
      </aside>

      <main className="main" id="top">
        <header className="topbar">
          <div className="breadcrumb">
            <span>PLAYGROUND</span>
            <b>/</b>
            {screenTitle}
          </div>
          <div className="topbar-right">
            <span className="safe-label">
              <i>✓</i>安全なシミュレーション
            </span>
            <button className="menu-button" onClick={() => setMenuOpen(value => !value)} aria-label="メニューを開閉">
              ☰
            </button>
            <span className="user-mark">RL</span>
          </div>
        </header>
        <div className="content">
          <Routes>
            <Route
              path="/"
              element={
                <Overview
                  latest={latest}
                  runsCount={runs.length}
                  onStart={() => navigate('experiment')}
                  onRecovery={() => navigate('recovery')}
                  onHistory={() => navigate('history')}
                  onOpenRun={openRun}
                />
              }
            />
            <Route
              path="/experiment"
              element={
                <ExperimentScreen
                  params={params}
                  update={update}
                  activePreset={activePreset}
                  onSelectPreset={applyPreset}
                  runMode={runMode}
                  onChangeMode={setRunMode}
                  result={result}
                  resultParams={resultParams || params}
                  runId={selectedRun}
                  viewingSaved={viewingSaved}
                  running={running}
                  runPhase={runPhase}
                  slowNotice={slowNotice}
                  error={error}
                  onRun={() => void execute(undefined, runMode)}
                  onNavigateRoute={navigateRoute}
                />
              }
            />
            <Route
              path="/recovery"
              element={
                <RecoveryScreen
                  result={result}
                  params={resultParams || params}
                  running={running}
                  error={error}
                  onRun={presetParams => void execute(presetParams, 'single')}
                />
              }
            />
            <Route
              path="/history"
              element={
                <HistoryScreen
                  runs={runs}
                  error={historyError}
                  onOpen={openRun}
                  onReloadParams={reloadParamsOnly}
                  onClear={() => void clearHistory()}
                />
              }
            />
            <Route path="/design" element={<DesignScreen onStart={() => navigate('experiment')} />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
          <footer>
            <span>
              RESILIENCE LAB <b>·</b> HIGH TRAFFIC PLAYGROUND
            </span>
            <span>Build for failure. Learn from signals.</span>
          </footer>
        </div>
      </main>
    </div>
  );
}

function NavItem({
  active,
  icon,
  label,
  onClick,
  live,
  badge,
}: {
  active: boolean;
  icon: string;
  label: string;
  onClick: () => void;
  live?: boolean;
  badge?: string;
}) {
  return (
    <button className={`nav-link ${active ? 'active' : ''}`} onClick={onClick}>
      <span>{icon}</span>
      {label}
      {live && <b className="nav-live" />}
      {badge && <em className="nav-count">{badge}</em>}
    </button>
  );
}

function Eyebrow({ children }: { children: ReactNode }) {
  return (
    <div className="eyebrow">
      <span className="eyebrow-mark">✳</span>
      {children}
    </div>
  );
}

function Overview({
  latest,
  runsCount,
  onStart,
  onRecovery,
  onHistory,
  onOpenRun,
}: {
  latest?: Run;
  runsCount: number;
  onStart: () => void;
  onRecovery: () => void;
  onHistory: () => void;
  onOpenRun: (run: Run) => void;
}) {
  return (
    <>
      <section className="intro">
        <div>
          <Eyebrow>HIGH TRAFFIC · RESILIENCE ENGINEERING</Eyebrow>
          <h1>
            負荷をかけて、
            <br />
            <em>強さを確かめる。</em>
          </h1>
          <p>
            予約リクエストが一気に押し寄せたら、どう守る？
            <br />
            並列数と障害を変えて、設計のふるまいを観察しよう。
          </p>
          <button className="jump-link" onClick={onStart}>
            負荷実験をはじめる <span>→</span>
          </button>
        </div>
        <HeroVisual />
      </section>
      <div className="overview-row">
        <div>
          <Eyebrow>YOUR WORKSPACE</Eyebrow>
          <h2>耐障害性の実験を、ひとつの場所に。</h2>
        </div>
        <div className="overview-copy">
          型を選ぶ → A/Bで比較 → 次へ飛ぶ
          <br />
          <b>履歴はブラウザー別に保存</b>
        </div>
      </div>
      <section className="overview-cards">
        <button className="overview-card primary-overview" onClick={onStart}>
          <span className="overview-card-icon">◈</span>
          <span className="overview-card-label">CORE EXPERIMENT</span>
          <b>予約負荷シミュレーション</b>
          <p>プリセット3種とA/B比較で、保護OFFとONの差を1回で検証。</p>
          <span className="overview-card-action">
            実験画面へ <i>→</i>
          </span>
        </button>
        <button className="overview-card" onClick={onHistory}>
          <span className="overview-card-icon history-icon">◷</span>
          <span className="overview-card-label">RECENT ACTIVITY</span>
          <b>実行履歴</b>
          <p>{runsCount ? `過去の実験 ${runsCount} 件の差分と条件を再読込できます。` : '実行結果を保存し、Before/After差分をあとから確認。'}</p>
          <span className="overview-card-action">
            履歴を見る <i>→</i>
          </span>
        </button>
        <button className="overview-card" onClick={onRecovery}>
          <span className="overview-card-icon recovery-icon">↻</span>
          <span className="overview-card-label">RECOVERY PLAYBOOK</span>
          <b>復旧・再試行</b>
          <p>スパイクや瞬断のプリセットでバックオフ動作を再現。</p>
          <span className="overview-card-action">
            プリセットを試す <i>→</i>
          </span>
        </button>
      </section>
      <section className="overview-lower">
        <div className="quick-guide">
          <div className="quick-guide-heading">
            <span>START HERE</span>
            <b>実験の進め方</b>
          </div>
          <div className="guide-steps">
            <div>
              <i>1</i>
              <span>
                <b>型を選ぶ</b>
                <small>軽め / 混雑 / 限界の3種</small>
              </span>
            </div>
            <div>
              <i>2</i>
              <span>
                <b>A/Bで実行</b>
                <small>保護OFFとONを同時比較</small>
              </span>
            </div>
            <div>
              <i>3</i>
              <span>
                <b>診断を読む</b>
                <small>壊れ方タグから次へ飛ぶ</small>
              </span>
            </div>
          </div>
        </div>
        {latest ? (
          <button className="last-run" onClick={() => onOpenRun(latest)}>
            <span className="last-run-head">
              LATEST RUN <i>↗</i>
            </span>
            <b>
              {latest.params.clients} 並列 · p95 {latest.result.p95_ms} ms
            </b>
            <small>
              {new Date(latest.createdAt).toLocaleString('ja-JP')} · エラー率 {latest.result.error_rate}%
            </small>
          </button>
        ) : (
          <div className="last-run no-run">
            <span className="last-run-head">LATEST RUN</span>
            <b>まだ実行履歴はありません</b>
            <small>最初のシナリオを実行するとここに表示します。</small>
          </div>
        )}
      </section>
      <div className="safety-note">
        <span>✓</span>
        <p>
          <b>安全に試せます。</b> このラボは仮想クライアントとサンプル予約枠だけを使います。実データや外部サービスには接続しません。
        </p>
      </div>
    </>
  );
}

function HeroVisual() {
  return (
    <div className="intro-visual" aria-hidden="true">
      <div className="visual-ring ring-a" />
      <div className="visual-ring ring-b" />
      <div className="visual-core">
        <span>R</span>
        <small>STAY AVAILABLE</small>
      </div>
      <div className="visual-node vn1" />
      <div className="visual-node vn2" />
      <div className="visual-node vn3" />
      <div className="visual-chip chip-one">
        traffic <b>↗ burst</b>
      </div>
      <div className="visual-chip chip-two">
        fallback <b>● ready</b>
      </div>
    </div>
  );
}

function ExperimentScreen({
  params,
  update,
  activePreset,
  onSelectPreset,
  runMode,
  onChangeMode,
  result,
  resultParams,
  runId,
  viewingSaved,
  running,
  runPhase,
  slowNotice,
  error,
  onRun,
  onNavigateRoute,
}: {
  params: Params;
  update: <K extends keyof Params>(key: K, value: Params[K]) => void;
  activePreset: PresetId;
  onSelectPreset: (id: Exclude<PresetId, 'custom'>) => void;
  runMode: RunMode;
  onChangeMode: (mode: RunMode) => void;
  result: Result | null;
  resultParams: Params;
  runId: string | null;
  viewingSaved: boolean;
  running: boolean;
  runPhase: number;
  slowNotice: boolean;
  error: string;
  onRun: () => void;
  onNavigateRoute: (path: string) => void;
}) {
  const phaseLabels = ['送信中', '競合発生', '再試行', '集計'];
  const currentStep = running ? 2 : result ? 3 : 1;

  return (
    <>
      <div className="screen-heading">
        <div>
          <Eyebrow>CORE EXPERIMENT · 3-STEP A/B WORKFLOW</Eyebrow>
          <h1>予約負荷シミュレーション</h1>
          <p>型を選んで A/B で比較し、1行診断から次の検証へ進めます。</p>
        </div>
        <span className="simulation-pill">
          <i /> ISOLATED SIMULATION
        </span>
      </div>

      <div className="exp-root">
        {/* 3-Step Navigation Bar */}
        <div className="step-bar" aria-label="実験の3ステップ">
          <div className={`step-bar-item ${currentStep === 1 ? 'active' : 'done'}`}>
            <span className="step-bar-num">{currentStep > 1 ? '✓' : '1'}</span>
            <div className="step-bar-copy">
              <b>Step 1：型を選ぶ</b>
              <small>実行数と負荷パターンを確定</small>
            </div>
          </div>
          <div className={`step-bar-item ${currentStep === 2 ? 'active' : currentStep === 3 ? 'done' : ''}`}>
            <span className="step-bar-num">{currentStep === 3 ? '✓' : '2'}</span>
            <div className="step-bar-copy">
              <b>Step 2：A/Bで走らせる</b>
              <small>保護OFF vs ONを1回で比較</small>
            </div>
          </div>
          <div className={`step-bar-item ${currentStep === 3 ? 'active' : ''}`}>
            <span className="step-bar-num">3</span>
            <div className="step-bar-copy">
              <b>Step 3：結果から次へ</b>
              <small>1行診断・QR控え・再現レシピ</small>
            </div>
          </div>
        </div>

        {/* Step 1: Preset buttons + Ramp-up/Spike + Collapsible sliders */}
        <section className="exp-panel">
          <div className="exp-section-head">
            <div>
              <h2>Step 1：型を選ぶ</h2>
              <p>まず3つのプリセットから選ぶと、並列数と枠数の設定に迷いません。</p>
            </div>
            <span className="safety-limit-badge">安全上限：最大 100 並列 / タイムアウト上限 5,000 ms</span>
          </div>

          <div className="exp-preset-grid">
            {experimentPresets.map(preset => (
              <button
                key={preset.id}
                type="button"
                className={`exp-preset-btn ${activePreset === preset.id ? 'selected' : ''}`}
                onClick={() => onSelectPreset(preset.id)}
              >
                <div className="exp-preset-top">
                  <span className="exp-preset-tag">{preset.tag}</span>
                  {activePreset === preset.id && <span className="exp-preset-check">選択中 ✓</span>}
                </div>
                <b>{preset.title}</b>
                <p>{preset.summary}</p>
                <div className="exp-preset-specs">
                  {preset.specs.map(spec => (
                    <span key={spec}>{spec}</span>
                  ))}
                </div>
              </button>
            ))}
          </div>

          <div className="pattern-row">
            <div className="pattern-label">
              <b>負荷パターン</b>
              <small>
                {params.load_pattern === 'ramp_up'
                  ? '段階上昇（Ramp-up）：約1秒かけて徐々に密度を上げ、変曲点を見つけやすくします。'
                  : '瞬間スパイク：短時間に一斉送信し、バースト耐性とキュー保護を確認します。'}
              </small>
            </div>
            <div className="segmented-control" role="group" aria-label="負荷パターン">
              <button
                type="button"
                className={params.load_pattern === 'spike' ? 'active' : ''}
                onClick={() => update('load_pattern', 'spike')}
              >
                瞬間スパイク
              </button>
              <button
                type="button"
                className={params.load_pattern === 'ramp_up' ? 'active' : ''}
                onClick={() => update('load_pattern', 'ramp_up')}
              >
                段階上昇（Ramp-up）
              </button>
            </div>
          </div>

          <details className="advanced-toggle">
            <summary>
              <span>詳細調整（スライダー・保護設定を個別に変更）</span>
              <small>
                現在：{params.clients}並列 · 枠{params.capacity} · 重複{params.duplicate_percent}% ·{' '}
                {params.inject_429 ? 'Chaos ON' : 'Chaos OFF'}
              </small>
            </summary>
            <div className="advanced-grid">
              <div className="advanced-group">
                <div className="advanced-group-title">TRAFFIC & CAPACITY</div>
                <RangeControl
                  label="同時リクエスト"
                  value={params.clients}
                  min={10}
                  max={100}
                  step={10}
                  unit=" 並列"
                  onChange={value => update('clients', value)}
                />
                <RangeControl
                  label="予約枠の上限"
                  value={params.capacity}
                  min={10}
                  max={100}
                  step={5}
                  unit=" 枠"
                  onChange={value => update('capacity', value)}
                />
                <RangeControl
                  label="通常の処理時間"
                  value={params.base_latency_ms}
                  min={0}
                  max={300}
                  step={10}
                  unit=" ms"
                  onChange={value => update('base_latency_ms', value)}
                />
                <Toggle
                  label="遅延・429を注入"
                  description="一部を遅延させ、HTTP 429を返す"
                  checked={params.inject_429}
                  onChange={value => update('inject_429', value)}
                />
                {params.inject_429 && (
                  <SelectControl
                    label="注入する追加遅延"
                    value={params.chaos_delay_ms}
                    options={[
                      [150, '150 ms'],
                      [350, '350 ms'],
                      [800, '800 ms'],
                      [1500, '1,500 ms'],
                    ]}
                    onChange={value => update('chaos_delay_ms', value)}
                  />
                )}
              </div>

              <div className="advanced-group">
                <div className="advanced-group-title">RATE LIMIT & BACKOFF</div>
                <Toggle
                  label="Token Bucket レート制限"
                  description="バーストを受け、時間経過で補充"
                  checked={params.rate_limit_enabled}
                  onChange={value => update('rate_limit_enabled', value)}
                />
                {params.rate_limit_enabled && (
                  <>
                    <SelectControl
                      label="毎秒の補充量"
                      value={params.rate_limit}
                      options={[
                        [30, '30 tokens / sec'],
                        [50, '50 tokens / sec'],
                        [70, '70 tokens / sec'],
                        [90, '90 tokens / sec'],
                      ]}
                      onChange={value => update('rate_limit', value)}
                    />
                    <SelectControl
                      label="初期バースト容量"
                      value={params.burst_capacity}
                      options={[
                        [10, '10 tokens'],
                        [20, '20 tokens'],
                        [40, '40 tokens'],
                        [60, '60 tokens'],
                        [80, '80 tokens'],
                      ]}
                      onChange={value => update('burst_capacity', value)}
                    />
                  </>
                )}
                <Toggle
                  label="自動バックオフ＆再試行"
                  description="429・遅延タイムアウト後に段階再送"
                  checked={params.auto_retry_enabled}
                  onChange={value => update('auto_retry_enabled', value)}
                />
                {params.auto_retry_enabled && (
                  <>
                    <SelectControl
                      label="最大再試行回数"
                      value={params.max_retries}
                      options={[
                        [0, '0 回'],
                        [1, '1 回'],
                        [2, '2 回'],
                        [3, '3 回'],
                        [5, '5 回'],
                      ]}
                      onChange={value => update('max_retries', value)}
                    />
                    <SelectControl
                      label="初期待機時間"
                      value={params.base_backoff_ms}
                      options={[
                        [50, '50 ms'],
                        [100, '100 ms'],
                        [150, '150 ms'],
                        [250, '250 ms'],
                        [500, '500 ms'],
                      ]}
                      onChange={value => update('base_backoff_ms', value)}
                    />
                    <SelectControl
                      label="最大バックオフ"
                      value={params.max_backoff_ms}
                      options={[
                        [500, '500 ms'],
                        [1200, '1,200 ms'],
                        [1500, '1,500 ms'],
                        [2500, '2,500 ms'],
                      ]}
                      onChange={value => update('max_backoff_ms', value)}
                    />
                    <SelectControl
                      label="タイムアウト判定"
                      value={params.timeout_ms}
                      options={[
                        [250, '250 ms'],
                        [350, '350 ms'],
                        [500, '500 ms'],
                        [1000, '1,000 ms'],
                      ]}
                      onChange={value => update('timeout_ms', value)}
                    />
                  </>
                )}
              </div>

              <div className="advanced-group">
                <div className="advanced-group-title">INTEGRITY & FAIL-SAFE</div>
                <Toggle
                  label="冪等性キー"
                  description="リトライによる二重予約を防ぐ"
                  checked={params.idempotency_enabled}
                  onChange={value => update('idempotency_enabled', value)}
                />
                <SelectControl
                  label="リプレイする割合"
                  value={params.duplicate_percent}
                  options={[
                    [0, '0% — なし'],
                    [10, '10% — 標準'],
                    [25, '25% — 高め'],
                    [40, '40% — ストレス'],
                  ]}
                  onChange={value => update('duplicate_percent', value)}
                />
                <Toggle
                  label="楽観ロック"
                  description="version照合で競合更新を検出"
                  checked={params.optimistic_lock}
                  onChange={value => update('optimistic_lock', value)}
                />
                <Toggle
                  label="グレースフルデグラデーション"
                  description="重い処理を切り離し受付を継続"
                  checked={params.graceful_degradation}
                  onChange={value => update('graceful_degradation', value)}
                />
                {params.graceful_degradation && (
                  <SelectControl
                    label="重い処理の同時実行枠"
                    value={params.heavy_slots}
                    options={[
                      [4, '4 枠'],
                      [8, '8 枠'],
                      [16, '16 枠'],
                      [32, '32 枠'],
                    ]}
                    onChange={value => update('heavy_slots', value)}
                  />
                )}
              </div>
            </div>
          </details>
        </section>

        {/* Step 2: Fixed run bar + phase progress */}
        <section className="run-bar" aria-label="Step 2 実験の実行">
          <div className="run-bar-main">
            <div className="run-bar-left">
              <div className="segmented-control" role="group" aria-label="実行モード">
                <button type="button" className={runMode === 'ab' ? 'active' : ''} onClick={() => onChangeMode('ab')}>
                  A/B比較（OFF vs ON）
                </button>
                <button type="button" className={runMode === 'single' ? 'active' : ''} onClick={() => onChangeMode('single')}>
                  単発実行
                </button>
              </div>
              <div className="run-bar-summary">
                <b>{params.clients}並列</b> · 枠{params.capacity} · {params.load_pattern === 'ramp_up' ? '段階上昇' : '瞬間スパイク'}
                {runMode === 'ab' ? '（保護OFFとONを同時比較）' : '（現在の設定のみ）'}
              </div>
            </div>
            <button className="exp-run-button" type="button" onClick={onRun} disabled={running}>
              {running ? '実験を実行中…' : runMode === 'ab' ? 'A/B比較を実行' : '実験を実行'} <span>{running ? '↻' : '→'}</span>
            </button>
          </div>

          {running && (
            <div className="phase-strip" role="status" aria-live="polite">
              {phaseLabels.map((label, index) => (
                <span key={label} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <span className={`phase-step ${index === runPhase ? 'active' : index < runPhase ? 'done' : ''}`}>
                    <i />
                    {label}
                  </span>
                  {index < phaseLabels.length - 1 && <span className="phase-arrow">→</span>}
                </span>
              ))}
              {slowNotice && <span className="phase-cold">応答待機中（初回起動やコールドスタートの可能性）…</span>}
            </div>
          )}

          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
        </section>

        {/* Step 3: Results */}
        <section className="exp-panel">
          <div className="output-head">
            <div className="panel-title">
              <span className="step-num">03</span>
              <div>
                <h3>実行結果・診断・再現レシピ</h3>
                <p>1行診断からボトルネックを確認し、QR控えや再現JSONへ進めます。</p>
              </div>
            </div>
            <span className={`run-state ${running ? 'running' : result ? 'done' : ''}`}>
              {running ? 'RUNNING' : result ? (viewingSaved ? 'SAVED RUN' : 'COMPLETE') : 'READY'}
            </span>
          </div>

          {result ? (
            <ResultView result={result} params={resultParams} runId={runId} onNavigateRoute={onNavigateRoute} />
          ) : (
            <div className="empty-state">
              <div className="empty-mark">◈</div>
              <b>Step 2 の「A/B比較を実行」を押すと、ここに診断結果が表示されます</b>
              <p>まずはおすすめの「混雑スパイク」のまま試してみましょう。</p>
              <div className="mini-hints">
                <span>保護OFF vs ON 同時比較</span>
                <span>1行ボトルネック診断</span>
                <span>QR控え・JSONコピー</span>
              </div>
            </div>
          )}
        </section>
      </div>
    </>
  );
}

function RangeControl({
  label,
  value,
  min,
  max,
  step,
  unit,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  unit: string;
  onChange: (value: number) => void;
}) {
  return (
    <div className="input-block">
      <div className="label-row">
        <label>{label}</label>
        <output>
          {value}
          {unit}
        </output>
      </div>
      <input
        aria-label={label}
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={event => onChange(+event.target.value)}
      />
      <div className="range-labels">
        <span>
          {min}
          {unit}
        </span>
        <span>
          {max}
          {unit}
        </span>
      </div>
    </div>
  );
}

function Toggle({
  label,
  description,
  checked,
  onChange,
}: {
  label: string;
  description: string;
  checked: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <label className="switch-row">
      <span>
        <b>{label}</b>
        <small>{description}</small>
      </span>
      <input type="checkbox" checked={checked} onChange={event => onChange(event.target.checked)} />
      <i className="switch" />
    </label>
  );
}

function SelectControl({
  label,
  value,
  options,
  onChange,
  disabled = false,
}: {
  label: string;
  value: number;
  options: [number, string][];
  onChange: (value: number) => void;
  disabled?: boolean;
}) {
  return (
    <div className={`sub-control ${disabled ? 'disabled' : ''}`}>
      <label>{label}</label>
      <select value={value} disabled={disabled} onChange={event => onChange(+event.target.value)}>
        {options.map(([option, text]) => (
          <option key={option} value={option}>
            {text}
          </option>
        ))}
      </select>
    </div>
  );
}

function ResultView({
  result,
  params,
  runId,
  onNavigateRoute,
}: {
  result: Result;
  params: Params;
  runId: string | null;
  onNavigateRoute: (path: string) => void;
}) {
  const [copiedType, setCopiedType] = useState<'none' | 'json' | 'curl'>('none');
  const primary = result.protected || result;
  const baseline = result.baseline;
  const comparison = result.comparison;
  const diagnosis = getFallbackDiagnosis(primary, params);
  const rateReplays = primary.retry_log.filter(event => event.status === '429').length;
  const timeoutReplays = primary.retry_log.filter(event => event.status === '504').length;
  const finalTimeouts = primary.timeout_errors ?? 0;
  const throughput = primary.throughput_rps ?? Number(((primary.success + primary.degraded_accepted) / Math.max(primary.elapsed_ms / 1000, 0.001)).toFixed(1));
  const prevented = primary.double_booking_prevented ?? primary.duplicate_hits + (params.optimistic_lock ? primary.conflict : 0);

  const receiptCode = `RL-${(runId || 'DEMO0001').slice(0, 8).toUpperCase()}`;
  const receiptStatus: 'issued' | 'pending' | 'blocked' =
    primary.success > 0 ? 'issued' : primary.degraded_accepted > 0 ? 'pending' : 'blocked';
  const receiptLabel =
    receiptStatus === 'issued' ? '控え発行済' : receiptStatus === 'pending' ? '同期待ち（受付済）' : '枠確保不可';
  const qrPayload = JSON.stringify({
    issuer: 'Resilience Lab',
    ticket: receiptCode,
    status: receiptStatus,
    success: primary.success,
    degraded: primary.degraded_accepted,
    pattern: primary.load_pattern || params.load_pattern,
  });

  const recipeJson = useMemo(() => JSON.stringify(params, null, 2), [params]);
  const endpointPath = result.mode === 'ab' ? '/api/experiments/compare' : '/api/experiments/run';
  const curlCommand = useMemo(
    () =>
      `curl -X POST "${window.location.origin}${endpointPath}" -H "Content-Type: application/json" -H "X-Lab-Session: cli-repro-session-0001" -d '${JSON.stringify(params)}'`,
    [endpointPath, params],
  );

  async function copyText(text: string, type: 'json' | 'curl') {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedType(type);
      window.setTimeout(() => setCopiedType('none'), 2200);
    } catch {
      setCopiedType('none');
    }
  }

  return (
    <div className="result-content" style={{ paddingTop: 12 }}>
      {/* 1. One-line bottleneck diagnosis card */}
      <div className={`diagnosis-banner severity-${diagnosis.severity}`}>
        <div className="diagnosis-main">
          <div className="diagnosis-tag-row">
            <span className="diagnosis-tag">{diagnosis.label}</span>
            <span className="diagnosis-mode-chip">
              {result.mode === 'ab' ? 'A/B比較（保護OFF vs ON）' : '単発実行'} ·{' '}
              {(primary.load_pattern || params.load_pattern) === 'ramp_up' ? '段階上昇' : '瞬間スパイク'}
            </span>
          </div>
          <p>{diagnosis.summary}</p>
        </div>
        <button className="diagnosis-action-btn" type="button" onClick={() => onNavigateRoute(diagnosis.next_action_route)}>
          {diagnosis.next_action_label} →
        </button>
      </div>

      {/* 2. Headline 4 KPIs */}
      <div className="headline-metrics">
        <div className="headline-card">
          <span>予約成功数</span>
          <b>{num(primary.success)}</b>
          <small>件 / {primary.capacity}枠</small>
          {comparison && (
            <div className={`headline-delta ${comparison.success_diff < 0 ? 'neg' : ''}`}>
              OFF比 {signedNum(comparison.success_diff, '件')}
            </div>
          )}
        </div>
        <div className="headline-card">
          <span>競合ブロック</span>
          <b>{num(primary.conflict)}</b>
          <small>件（409）</small>
          <div className="headline-delta">二重予約防止 {num(prevented)}件</div>
        </div>
        <div className="headline-card">
          <span>p95 レイテンシ</span>
          <b>{num(primary.p95_ms)}</b>
          <small>ms</small>
          {comparison && (
            <div className={`headline-delta ${comparison.p95_delta_ms > 0 ? 'neg' : ''}`}>
              OFF比 {signedNum(comparison.p95_delta_ms, ' ms')}
            </div>
          )}
        </div>
        <div className="headline-card">
          <span>実質スループット</span>
          <b>{num(throughput)}</b>
          <small>req/s</small>
          {comparison && (
            <div className={`headline-delta ${comparison.throughput_diff < 0 ? 'neg' : ''}`}>
              OFF比 {signedNum(comparison.throughput_diff, ' req/s')}
            </div>
          )}
        </div>
      </div>

      {/* 3. A/B side-by-side comparison */}
      {baseline && comparison && (
        <section className="ab-section" aria-label="保護OFFとONの比較">
          <div className="ab-headline">
            <b>A/B比較：保護OFF（素のAPI） vs 保護ON</b>
            <span>{comparison.headline}</span>
          </div>
          <div className="ab-grid">
            <div className="ab-card off">
              <div className="ab-card-head">
                <span className="ab-badge">A · 保護OFF</span>
                <small>冪等キー / ロック / 再試行 / 制限 すべてOFF</small>
              </div>
              <div className="ab-metrics-list">
                <div className={`ab-metric ${(baseline.duplicate_accepted ?? 0) > 0 ? 'risk' : ''}`}>
                  <span>二重予約リスク</span>
                  <b>{num(baseline.duplicate_accepted ?? 0)}</b>
                  <small>件</small>
                </div>
                <div className="ab-metric">
                  <span>最終エラー率</span>
                  <b>{baseline.error_rate}</b>
                  <small>%</small>
                </div>
                <div className="ab-metric">
                  <span>p95 レイテンシ</span>
                  <b>{num(baseline.p95_ms)}</b>
                  <small>ms</small>
                </div>
                <div className="ab-metric">
                  <span>受付継続</span>
                  <b>{num(baseline.degraded_accepted)}</b>
                  <small>件</small>
                </div>
              </div>
            </div>

            <div className="ab-card on">
              <div className="ab-card-head">
                <span className="ab-badge">B · 保護ON</span>
                <small>冪等キー / 楽観ロック / バックオフ / 制限 適用</small>
              </div>
              <div className="ab-metrics-list">
                <div className="ab-metric safe">
                  <span>二重予約リスク</span>
                  <b>{num(primary.duplicate_accepted ?? 0)}</b>
                  <small>件</small>
                </div>
                <div className="ab-metric">
                  <span>最終エラー率</span>
                  <b>{primary.error_rate}</b>
                  <small>%</small>
                </div>
                <div className="ab-metric">
                  <span>p95 レイテンシ</span>
                  <b>{num(primary.p95_ms)}</b>
                  <small>ms</small>
                </div>
                <div className="ab-metric safe">
                  <span>受付継続</span>
                  <b>{num(primary.degraded_accepted)}</b>
                  <small>件</small>
                </div>
              </div>
            </div>
          </div>
        </section>
      )}

      {/* 4. Business-oriented integrity metrics */}
      <div className="integrity-grid">
        <div className="integrity-card">
          <span>冪等キー重複吸収</span>
          <b>{num(primary.duplicate_hits)}</b>
          <small>件</small>
          <em>再送対象 {primary.replayed_requests ?? 0}件中</em>
        </div>
        <div className="integrity-card">
          <span>楽観ロック再試行</span>
          <b>{num(primary.optimistic_retries)}</b>
          <small>回</small>
          <em>version競合 {primary.optimistic_conflicts}回</em>
        </div>
        <div className="integrity-card">
          <span>キュー滞留時間</span>
          <b>{num(primary.queue_wait_avg_ms ?? 0)}</b>
          <small>ms avg</small>
          <em>p95 {primary.queue_wait_p95_ms ?? 0} ms</em>
        </div>
        <div className="integrity-card">
          <span>HTTP 429 / 504</span>
          <b>{num(primary.rate_limited + primary.chaos_429 + rateReplays + timeoutReplays + finalTimeouts)}</b>
          <small>件</small>
          <em>最終504: {finalTimeouts}件 / 再試行 {primary.retries}回</em>
        </div>
      </div>

      {/* 5. Time-series chart (with baseline overlay in A/B mode) */}
      <TrendChart points={primary.timeline} baselinePoints={baseline?.timeline} elapsed={primary.elapsed_ms} />

      {/* 6. QR Receipt preview + Repro JSON/CLI recipe */}
      <div className="extras-grid">
        <section className="receipt-card" aria-label="受付フェーズ連動 QR控え">
          <div className="receipt-head">
            <b>受付QR控えプレビュー</b>
            <span className={`receipt-state ${receiptStatus}`}>{receiptLabel}</span>
          </div>
          <div className="receipt-body">
            <div className="receipt-qr">
              <QRCodeSVG value={qrPayload} size={88} level="M" includeMargin bgColor="#ffffff" fgColor="#173d35" />
            </div>
            <div className="receipt-meta">
              <code>{receiptCode}</code>
              <small>
                {receiptStatus === 'issued'
                  ? `予約枠 ${primary.success} 件が確定。サンプル受付控えを発行しました。`
                  : receiptStatus === 'pending'
                    ? `高負荷のため ${primary.degraded_accepted} 件は同期待ち（accepted）で受付済です。`
                    : '有効な受付枠を確保できなかったため、控え発行は見送りです。'}
              </small>
              <small>※ サンプル情報のみ（実チケットではありません）</small>
            </div>
          </div>
        </section>

        <section className="recipe-card" aria-label="再現用レシピ">
          <div className="recipe-head">
            <b>再現用レシピ（検証条件エクスポート）</b>
            <div className="recipe-actions">
              <button className="recipe-btn primary" type="button" onClick={() => void copyText(recipeJson, 'json')}>
                {copiedType === 'json' ? 'JSONをコピー済 ✓' : 'JSONをコピー'}
              </button>
              <button className="recipe-btn" type="button" onClick={() => void copyText(curlCommand, 'curl')}>
                {copiedType === 'curl' ? 'curlをコピー済 ✓' : 'curlコマンドをコピー'}
              </button>
            </div>
          </div>
          <pre className="recipe-pre">{recipeJson}</pre>
        </section>
      </div>

      {/* 7. Run trace */}
      <div className="trace">
        <div className="trace-head">
          <b>RUN TRACE</b>
          <span>
            {primary.elapsed_ms} ms · {primary.clients} virtual clients
          </span>
        </div>
        <TraceRow
          label="OPTIMISTIC LOCK"
          detail={`${primary.optimistic_conflicts} conflicts · ${primary.optimistic_retries} retries`}
          signal={primary.optimistic_conflicts > 0}
        />
        <TraceRow
          label="AUTO BACKOFF"
          detail={`${primary.retries} retries · ${primary.attempt_error_rate}% attempt error rate`}
          signal={primary.retries > 0}
        />
        <TraceRow
          label="IDEMPOTENCY"
          detail={`${params.idempotency_enabled ? primary.duplicate_hits : 0} suppressed · ${primary.duplicate_accepted ?? 0} duplicate accepted`}
          signal={(primary.duplicate_accepted ?? 0) > 0}
        />
        <TraceRow
          label="FAIL-SAFE"
          detail={`${primary.heavy_processed} heavy · ${primary.degraded_accepted} accepted`}
          signal={primary.degraded_accepted > 0}
        />
        <TraceRow
          label="RATE / TIMEOUT"
          detail={`${primary.rate_limited + rateReplays} rate-limit · ${primary.chaos_429 + timeoutReplays + finalTimeouts} transient/504`}
          signal={primary.rate_limited + primary.chaos_429 + rateReplays + timeoutReplays + finalTimeouts > 0}
        />
      </div>
    </div>
  );
}

function TraceRow({ label, detail, signal = false }: { label: string; detail: string; signal?: boolean }) {
  return (
    <div className="trace-row">
      <code>{label}</code>
      <span>{detail}</span>
      <span className={`trace-badge ${signal ? 'warn' : ''}`}>{signal ? 'SIGNAL' : 'OK'}</span>
    </div>
  );
}

function RecoveryScreen({
  result,
  params,
  running,
  error,
  onRun,
}: {
  result: Result | null;
  params: Params;
  running: boolean;
  error: string;
  onRun: (params: Params) => void;
}) {
  const active = result?.protected || result;
  const recovered = active ? new Set(active.retry_log.filter(event => event.result === 'recovered').map(event => event.client_id)).size : 0;
  return (
    <>
      <div className="screen-heading">
        <div>
          <Eyebrow>RECOVERY PLAYBOOK · BACKOFF & RETRIES</Eyebrow>
          <h1>復旧・再試行ラボ</h1>
          <p>一時的な429や遅延を、指数バックオフと上限付き再試行で吸収する流れを確認します。</p>
        </div>
        <span className="simulation-pill">
          <i /> LIGHTWEIGHT REPLAY
        </span>
      </div>
      <div className="preset-heading">
        <div>
          <span className="step-num">01</span>
          <b>実験プリセット</b>
        </div>
        <small>選ぶと設定を反映してすぐ実行します。</small>
      </div>
      <div className="preset-grid">
        {(Object.entries(recoveryPresets) as ['spike' | 'intermittent', (typeof recoveryPresets)['spike']][]).map(([key, preset]) => (
          <article className={`preset-card ${key}`} key={key}>
            <div className="preset-card-top">
              <span>{key === 'spike' ? 'TRAFFIC BURST' : 'TRANSIENT FAILURE'}</span>
              <i>{key === 'spike' ? '↗' : '↻'}</i>
            </div>
            <h2>{preset.title}</h2>
            <p>{preset.summary}</p>
            <div className="preset-specs">
              <span>{preset.params.clients} 並列</span>
              <span>{preset.params.inject_429 ? `${preset.params.chaos_delay_ms}ms + 429` : `${preset.params.burst_capacity} burst tokens`}</span>
              <span>retry {preset.params.max_retries}x</span>
            </div>
            <button className="preset-run" disabled={running} onClick={() => onRun(preset.params)}>
              {running ? '実行中…' : 'このプリセットを実行'} <b>→</b>
            </button>
          </article>
        ))}
      </div>

      <div className="recovery-principles">
        <div>
          <span>01</span>
          <b>Retry-Afterを待つ</b>
          <p>429直後の再送集中を避け、トークン補充を待ちます。</p>
        </div>
        <div>
          <span>02</span>
          <b>指数バックオフ + jitter</b>
          <p>待機を段階的に伸ばし、複数クライアントの再送を分散。</p>
        </div>
        <div>
          <span>03</span>
          <b>上限で打ち切る</b>
          <p>回復しない依存先へ無限に負荷をかけません。</p>
        </div>
      </div>

      {error && (
        <p className="form-error recovery-error" role="alert">
          {error}
        </p>
      )}
      {active ? (
        <section className="panel recovery-results">
          <div className="recovery-results-head">
            <div>
              <Eyebrow>RECOVERY SIGNALS</Eyebrow>
              <h2>再試行の結果</h2>
            </div>
            <button className="quiet-button" onClick={() => downloadEvidence(active, params)}>
              結果JSONを保存 ↓
            </button>
          </div>
          <div className="recovery-metrics">
            <div>
              <span>再試行回数</span>
              <b>{active.retries}</b>
            </div>
            <div>
              <span>回復したクライアント</span>
              <b>{recovered}</b>
            </div>
            <div>
              <span>試行エラー率</span>
              <b>{active.attempt_error_rate}%</b>
            </div>
            <div>
              <span>最終エラー率</span>
              <b>{active.error_rate}%</b>
            </div>
            <div>
              <span>p95</span>
              <b>
                {active.p95_ms}
                <small> ms</small>
              </b>
            </div>
          </div>
          <TrendChart points={active.timeline} elapsed={active.elapsed_ms} />
          <RetryLog events={active.retry_log} idempotencyEnabled={params.idempotency_enabled} />
        </section>
      ) : (
        <div className="recovery-empty">
          <div className="empty-mark">↻</div>
          <b>プリセットを実行すると、復旧ログが表示されます</b>
          <p>瞬断・遅延を選ぶと429 / 504後の再送を確認できます。</p>
        </div>
      )}
      <section className="ci-evidence">
        <div>
          <Eyebrow>LOCAL / CI · HTTP LOAD EVIDENCE</Eyebrow>
          <h2>公開デモと実HTTP負荷の結果を分ける</h2>
          <p>公開画面は100仮想クライアントまでの軽量な再現です。実際の同時HTTP接続を計測するときはk6を使い、JSONサマリーを保存できます。</p>
          <code>k6 run --summary-export=reports/k6-summary.json scripts/k6-resilience.js</code>
        </div>
        <span className="ci-badge">100 VUs</span>
      </section>
    </>
  );
}

function RetryLog({ events, idempotencyEnabled }: { events: RetryEvent[]; idempotencyEnabled: boolean }) {
  const recent = [...events].reverse().slice(0, 50);
  return (
    <div className="retry-log">
      <div className="retry-log-head">
        <div>
          <h3>自動バックオフ・再試行ログ</h3>
          <p>発生順の直近50件 · {idempotencyEnabled ? 'client単位で同じ冪等キーを再利用' : '冪等性キーOFF · retryは新規操作として扱う'}</p>
        </div>
        <span>{events.length} EVENTS</span>
      </div>
      {recent.length ? (
        <div className="retry-table-wrap">
          <table className="retry-table">
            <thead>
              <tr>
                <th>経過</th>
                <th>client</th>
                <th>試行</th>
                <th>トリガー</th>
                <th>HTTP</th>
                <th>Retry-After</th>
                <th>待機</th>
                <th>最終状態</th>
              </tr>
            </thead>
            <tbody>
              {recent.map((event, index) => (
                <tr key={`${event.client_id}-${event.attempt}-${index}`}>
                  <td>{Math.round(event.at_ms)} ms</td>
                  <td>#{event.client_id}</td>
                  <td>{event.attempt}</td>
                  <td>{event.trigger === 'rate_limit' ? 'Token Bucket' : event.trigger === 'chaos' ? 'Chaos 429' : 'Timeout'}</td>
                  <td>
                    <b className="http-status">{event.status}</b>
                  </td>
                  <td>{event.retry_after_ms ? `${event.retry_after_ms} ms` : '—'}</td>
                  <td>{event.backoff_ms} ms</td>
                  <td>
                    <span className={`retry-outcome ${event.result}`}>
                      {event.result === 'recovered' ? `回復 · ${event.final_status}` : event.result === 'exhausted' ? `上限 · ${event.final_status}` : '停止'}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="retry-log-empty">この実行では再試行は発生しませんでした。</div>
      )}
    </div>
  );
}

function downloadEvidence(result: Result, params: Params) {
  const blob = new Blob([JSON.stringify({ app: 'Resilience Lab', exported_at: new Date().toISOString(), params, result }, null, 2)], {
    type: 'application/json',
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `resilience-run-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
  link.click();
  URL.revokeObjectURL(url);
}

function TrendChart({
  points,
  baselinePoints,
  elapsed,
}: {
  points: Point[];
  baselinePoints?: Point[];
  elapsed: number;
}) {
  const chart = useMemo(() => {
    const left = 38;
    const right = 590;
    const top = 15;
    const bottom = 160;
    const allP95 = [...points.map(point => point.p95_ms), ...(baselinePoints || []).map(point => point.p95_ms)];
    const maxP95 = Math.max(100, ...allP95) * 1.15;
    const maxError = Math.max(10, ...points.map(point => point.error_rate)) * 1.15;
    const x = (index: number, total: number) => (total < 2 ? (left + right) / 2 : left + (index * (right - left)) / (total - 1));
    const yP = (value: number) => bottom - (value / maxP95) * (bottom - top);
    const yE = (value: number) => bottom - (value / maxError) * (bottom - top);
    return { left, right, top, bottom, maxP95, maxError, x, yP, yE };
  }, [points, baselinePoints]);

  return (
    <div className="chart-card">
      <div className="chart-title">
        <div>
          <b>システムのふるまい</b>
          <small>100ms区間ごとのp95とエラー率{baselinePoints?.length ? '（保護OFFのp95破線を重ね描き）' : ''}</small>
        </div>
        <div className="legend">
          <span>
            <i className="legend-p95" />
            p95 ms
          </span>
          {baselinePoints?.length ? (
            <span>
              <i className="legend-baseline" />
              OFF p95 ms
            </span>
          ) : null}
          <span>
            <i className="legend-error" />
            エラー率 %
          </span>
        </div>
      </div>
      <div className="chart-wrap">
        <svg viewBox="0 0 620 190" role="img" aria-label="p95レイテンシとエラー率の推移">
          {[0, 1, 2, 3].map(index => {
            const y = chart.top + (index * (chart.bottom - chart.top)) / 3;
            return (
              <g key={index}>
                <line className="chart-grid" x1={chart.left} y1={y} x2={chart.right} y2={y} />
                <text className="chart-label" x="2" y={y + 3}>
                  {Math.round((chart.maxP95 * (3 - index)) / 3)}
                </text>
                <text className="chart-label" x="594" y={y + 3}>
                  {Math.round((chart.maxError * (3 - index)) / 3)}%
                </text>
              </g>
            );
          })}
          {baselinePoints && baselinePoints.length > 0 && (
            <path
              className="chart-line-baseline"
              d={baselinePoints
                .map((point, index) => `${index ? 'L' : 'M'} ${chart.x(index, baselinePoints.length)} ${chart.yP(point.p95_ms)}`)
                .join(' ')}
            />
          )}
          {points.length > 0 && (
            <>
              <path
                className="chart-line-p95"
                d={points.map((point, index) => `${index ? 'L' : 'M'} ${chart.x(index, points.length)} ${chart.yP(point.p95_ms)}`).join(' ')}
              />
              <path
                className="chart-line-error"
                d={points.map((point, index) => `${index ? 'L' : 'M'} ${chart.x(index, points.length)} ${chart.yE(point.error_rate)}`).join(' ')}
              />
              {points.map((point, index) => (
                <g key={`${point.t_ms}-${index}`}>
                  <circle className="chart-dot-p95" cx={chart.x(index, points.length)} cy={chart.yP(point.p95_ms)} r="2.7">
                    <title>p95 {point.p95_ms} ms</title>
                  </circle>
                  <circle className="chart-dot-error" cx={chart.x(index, points.length)} cy={chart.yE(point.error_rate)} r="2.5">
                    <title>エラー率 {point.error_rate}%</title>
                  </circle>
                </g>
              ))}
            </>
          )}
        </svg>
      </div>
      <div className="chart-axis">
        <span>実行開始</span>
        <span>{Math.round(elapsed)} ms</span>
      </div>
    </div>
  );
}

function HistoryScreen({
  runs,
  error,
  onOpen,
  onReloadParams,
  onClear,
}: {
  runs: Run[];
  error: string;
  onOpen: (run: Run) => void;
  onReloadParams: (run: Run) => void;
  onClear: () => void;
}) {
  const [expandedId, setExpandedId] = useState<string | null>(null);

  return (
    <>
      <div className="screen-heading">
        <div>
          <Eyebrow>SESSION RUNS · SNAPSHOT & DIFF</Eyebrow>
          <h1>実行履歴</h1>
          <p>スナップショットから Before / After 差分を確認し、条件を再読込して再検証できます。</p>
        </div>
        {runs.length > 0 && (
          <button className="quiet-button" onClick={onClear}>
            履歴を削除
          </button>
        )}
      </div>
      <div className="hist-root">
        {error && (
          <p className="hist-error" role="alert">
            {error}
          </p>
        )}
        {runs.length ? (
          runs.map((run, index) => {
            const expanded = expandedId === run.id;
            const prevRun = runs[index + 1];
            const isAb = run.result.mode === 'ab' && run.result.baseline;
            const diagnosis = getFallbackDiagnosis(run.result.protected || run.result, run.params);
            return (
              <article className="hist-card" key={run.id}>
                <button
                  type="button"
                  className="hist-card-head"
                  onClick={() => setExpandedId(current => (current === run.id ? null : run.id))}
                >
                  <span className="history-ordinal">{String(index + 1).padStart(2, '0')}</span>
                  <span className="hist-main">
                    <span className="hist-badges">
                      <span className={`hist-badge ${isAb ? 'ab' : ''}`}>{isAb ? 'A/B比較' : '単発'}</span>
                      <span className={`hist-badge ${diagnosis.severity === 'alert' ? 'alert' : diagnosis.severity === 'warn' ? 'warn' : ''}`}>
                        {diagnosis.label}
                      </span>
                      <span className="hist-badge">{run.params.load_pattern === 'ramp_up' ? '段階上昇' : 'スパイク'}</span>
                    </span>
                    <b>
                      {run.params.clients} 並列 · 予約枠 {run.params.capacity}
                    </b>
                    <small>
                      {new Date(run.createdAt).toLocaleString('ja-JP')} · 重複 {run.params.duplicate_percent}% ·{' '}
                      {run.params.inject_429 ? 'Chaos ON' : 'Chaos OFF'}
                    </small>
                  </span>
                  <span className="hist-result">
                    <b>p95 {run.result.p95_ms} ms</b>
                    <small>エラー率 {run.result.error_rate}%</small>
                  </span>
                  <span className="history-arrow">{expanded ? '↓' : '→'}</span>
                </button>

                {expanded && (
                  <div className="hist-body">
                    <div className="hist-diff-grid">
                      {isAb && run.result.baseline ? (
                        <>
                          <div className="hist-diff-item">
                            <span>二重予約リスク（OFF → ON）</span>
                            <code>
                              {run.result.baseline.duplicate_accepted ?? 0} → {run.result.duplicate_accepted ?? 0} 件
                            </code>
                          </div>
                          <div className="hist-diff-item">
                            <span>エラー率（OFF → ON）</span>
                            <code>
                              {run.result.baseline.error_rate}% → {run.result.error_rate}%
                            </code>
                          </div>
                          <div className="hist-diff-item">
                            <span>p95（OFF → ON）</span>
                            <code>
                              {run.result.baseline.p95_ms} → {run.result.p95_ms} ms
                            </code>
                          </div>
                          <div className="hist-diff-item">
                            <span>残枠（OFF → ON）</span>
                            <code>
                              {run.result.snapshot?.before_remaining ?? run.result.baseline.remaining} →{' '}
                              {run.result.snapshot?.after_remaining ?? run.result.remaining} 枠
                            </code>
                          </div>
                        </>
                      ) : (
                        <>
                          <div className="hist-diff-item">
                            <span>比較対象</span>
                            <code>{prevRun ? '前回実行 → 今回' : '初回実行スナップショット'}</code>
                          </div>
                          <div className="hist-diff-item">
                            <span>並列数</span>
                            <code>{prevRun ? `${prevRun.params.clients} → ${run.params.clients}` : run.params.clients}</code>
                          </div>
                          <div className="hist-diff-item">
                            <span>p95</span>
                            <code>{prevRun ? `${prevRun.result.p95_ms} → ${run.result.p95_ms} ms` : `${run.result.p95_ms} ms`}</code>
                          </div>
                          <div className="hist-diff-item">
                            <span>残枠</span>
                            <code>{prevRun ? `${prevRun.result.remaining} → ${run.result.remaining} 枠` : `${run.result.remaining} 枠`}</code>
                          </div>
                        </>
                      )}
                    </div>
                    <div className="hist-actions">
                      <button type="button" className="recipe-btn" onClick={() => onReloadParams(run)}>
                        条件を再読込
                      </button>
                      <button type="button" className="recipe-btn primary" onClick={() => onOpen(run)}>
                        結果画面を開く →
                      </button>
                    </div>
                  </div>
                )}
              </article>
            );
          })
        ) : (
          <div className="history-empty">
            <div className="empty-mark">◷</div>
            <b>まだ実行履歴はありません</b>
            <p>実験を実行すると、条件とスナップショット差分がここに保存されます。</p>
          </div>
        )}
      </div>
    </>
  );
}

function DesignScreen({ onStart }: { onStart: () => void }) {
  return (
    <>
      <div className="screen-heading">
        <div>
          <Eyebrow>ENGINEERING NOTES · TRADE-OFFS</Eyebrow>
          <h1>設計ガイド</h1>
          <p>実験で動かしている保護策と、実サービスに組み込むときの考え方。</p>
        </div>
      </div>
      <div className="design-intro">
        <span className="design-intro-icon">⌘</span>
        <div>
          <b>ひとつの指標だけで強さは判断できない。</b>
          <p>成功数・p95・エラー率・受付継続数を合わせて見て、ユーザーへの影響と容量の使い方を読みます。</p>
        </div>
      </div>
      <div className="design-detail-grid">
        <DesignDetail
          number="01"
          code="DUPLICATE SAFETY"
          title="冪等性キー"
          icon="⌁"
          tone="mint"
          what="クライアントがタイムアウト後に同じ操作を再送しても、同じキーには同じ結果を返します。"
          observe="リプレイ件数と予約成功数を比較。A/B比較で保護OFF時の二重予約リスクと比べます。"
          tradeoff="キーの保存期間、キー衝突、結果データの保持コストを決める必要があります。"
        />
        <DesignDetail
          number="02"
          code="OPTIMISTIC CONCURRENCY"
          title="楽観ロック"
          icon="⇄"
          tone="blue"
          what="読み取ったversionと更新時のversionを比べ、先に更新されていたら競合として再試行します。"
          observe="version競合と再試行回数が増える条件を探し、枠数と並列数を調整します。"
          tradeoff="競合が非常に多い場合は再試行が増えます。バックオフと再試行上限が必要です。"
        />
        <DesignDetail
          number="03"
          code="TOKEN BUCKET"
          title="Token Bucket レート制限"
          icon="⏱"
          tone="amber"
          what="初期トークンで短いバーストを受け、時間経過でトークンを補充して定常レートを制御します。"
          observe="初期容量と毎秒の補充量を別々に変え、429・p95・エラー率を見ます。"
          tradeoff="これは実験ごとのインメモリ制御です。本番の複数インスタンスでは共有ストアなどを使います。"
        />
        <DesignDetail
          number="04"
          code="GRACEFUL DEGRADATION"
          title="受付と重い処理を分離"
          icon="↗"
          tone="green"
          what="重い処理の同時実行枠を絞り、枠が埋まっても受付側は応答を返します。"
          observe="heavy処理件数とaccepted件数を見て、入口の可用性と処理遅延を分けて考えます。"
          tradeoff="このデモは永続キューを持ちません。本番ではキューの耐久性、再処理、順序、滞留監視が必要です。"
        />
      </div>
      <div className="architecture-panel">
        <div>
          <Eyebrow>IMPLEMENTATION BOUNDARY</Eyebrow>
          <h2>このデモの構成</h2>
        </div>
        <div className="architecture-flow">
          <span>React + TypeScript</span>
          <i>→</i>
          <span>React Router + Vite</span>
          <i>→</i>
          <span>FastAPI</span>
          <i>→</i>
          <span>A/B async simulation</span>
          <i>→</i>
          <span>SQLite WAL history</span>
        </div>
        <p>仮想予約枠・Token Bucket・並行カウンタは実験中だけメモリ上で動き、結果とスナップショットをSQLite WALに保存します。実予約DB・決済・外部サービスには接続しません。</p>
      </div>
      <button className="run-button design-cta" onClick={onStart}>
        実験画面で試す <span>→</span>
      </button>
    </>
  );
}

function DesignDetail({
  number,
  code,
  title,
  icon,
  tone,
  what,
  observe,
  tradeoff,
}: {
  number: string;
  code: string;
  title: string;
  icon: string;
  tone: string;
  what: string;
  observe: string;
  tradeoff: string;
}) {
  return (
    <article className="design-detail">
      <div className={`design-icon ${tone}`}>{icon}</div>
      <div className="design-index">
        {number} / {code}
      </div>
      <h2>{title}</h2>
      <div className="detail-copy">
        <b>しくみ</b>
        <p>{what}</p>
      </div>
      <div className="detail-copy">
        <b>実験で見る</b>
        <p>{observe}</p>
      </div>
      <div className="detail-copy tradeoff">
        <b>トレードオフ</b>
        <p>{tradeoff}</p>
      </div>
    </article>
  );
}
