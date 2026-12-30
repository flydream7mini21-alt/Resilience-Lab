import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { QRCodeSVG } from 'qrcode.react';

type Role = 'Viewer' | 'Approver' | 'Proxy';
type Tab = 'overview' | 'diff' | 'operations' | 'audit';
type Stage = 'A' | 'B' | 'C';
type Config = { retryLimit: number; queueCapacity: number; maintenanceMode: boolean };
type Snapshot = { id: string; title: string; createdAt: number; config: Config };
type EventItem = { id: string; title: string; detail: string; at: number; kind: 'system' | 'access' | 'change' | 'load' | 'receipt' | 'restore'; snapshotId?: string };
type Receipt = { id: string; payload: string; issuedAt: number; version: number };
type Mission = { incident: boolean; jitExpiresAt: number | null; base: Config; before: Config | null; config: Config; snapshots: Snapshot[]; selectedSnapshot: string; events: EventItem[]; receipt: Receipt | null; selectedStage: Stage };

const key = 'resilience-lab-mission-v1';
const roleKey = 'resilience-lab-demo-role-v1';
const defaultConfig: Config = { retryLimit: 2, queueCapacity: 24, maintenanceMode: false };
function freshMission(): Mission {
  const baseline: Snapshot = { id: 'baseline', title: '開始時点', createdAt: Date.now(), config: { ...defaultConfig } };
  return { incident: false, jitExpiresAt: null, base: { ...defaultConfig }, before: null, config: { ...defaultConfig }, snapshots: [baseline], selectedSnapshot: baseline.id, events: [], receipt: null, selectedStage: 'A' };
}
function readMission(): Mission {
  try {
    const stored = localStorage.getItem(key);
    if (!stored) return freshMission();
    const saved = JSON.parse(stored) as Partial<Mission>;
    const initial = freshMission();
    return { ...initial, ...saved, base: { ...defaultConfig, ...saved.base }, config: { ...defaultConfig, ...saved.config }, snapshots: saved.snapshots?.length ? saved.snapshots : initial.snapshots, events: saved.events || [] };
  } catch { return freshMission(); }
}
function record(state: Mission, title: string, detail: string, kind: EventItem['kind'], config?: Config): Mission {
  const at = Date.now();
  let snapshots = state.snapshots;
  let snapshotId: string | undefined;
  if (config) {
    snapshotId = crypto.randomUUID();
    snapshots = [{ id: snapshotId, title, createdAt: at, config: { ...config } }, ...snapshots].slice(0, 40);
  }
  const event: EventItem = { id: crypto.randomUUID(), title, detail, at, kind, snapshotId };
  return { ...state, snapshots, events: [event, ...state.events].slice(0, 60) };
}
const roleHelp: Record<Role, string> = {
  Viewer: '閲覧のみ。変更ボタンはロックされています。',
  Approver: '代理担当へ5分の一時権限を発行できます。',
  Proxy: '承認済みJIT権限が有効な間だけ代理変更できます。',
};
const tabNames: Record<Tab, string> = { overview: '次の一手', diff: 'Before / After', operations: '負荷・QR控え', audit: '監査タイムライン' };

export default function MissionBoard({ onOpenExperiment }: { onOpenExperiment: () => void }) {
  const navigate = useNavigate();
  const [mission, setMission] = useState<Mission>(readMission);
  const [role, setRole] = useState<Role>(() => {
    try { const saved = localStorage.getItem(roleKey); return saved === 'Approver' || saved === 'Proxy' ? saved : 'Viewer'; }
    catch { return 'Viewer'; }
  });
  const [activeTab, setActiveTab] = useState<Tab>('overview');
  const [now, setNow] = useState(Date.now());
  const [apiState, setApiState] = useState<'checking' | 'ready' | 'waking' | 'offline'>('checking');
  const [toast, setToast] = useState('');
  const [copied, setCopied] = useState(false);
  const jitActive = role === 'Proxy' && !!mission.jitExpiresAt && mission.jitExpiresAt > now;
  const secondsLeft = mission.jitExpiresAt ? Math.max(0, Math.ceil((mission.jitExpiresAt - now) / 1000)) : 0;
  const selectedSnapshot = mission.snapshots.find(item => item.id === mission.selectedSnapshot) || mission.snapshots[mission.snapshots.length - 1];
  const before = mission.before || mission.base;
  const changed = useMemo(() => Object.keys(defaultConfig).filter(name => before[name as keyof Config] !== mission.config[name as keyof Config]), [before, mission.config]);

  useEffect(() => { try { localStorage.setItem(key, JSON.stringify(mission)); } catch { /* This demo keeps state in memory when storage is unavailable. */ } }, [mission]);
  useEffect(() => { try { localStorage.setItem(roleKey, role); } catch { /* Role selection is only a local demo preference. */ } }, [role]);
  useEffect(() => { const timer = window.setInterval(() => setNow(Date.now()), 1000); return () => window.clearInterval(timer); }, []);
  useEffect(() => {
    let alive = true;
    const check = async () => {
      try { const response = await fetch('/api/health', { cache: 'no-store' }); if (alive) setApiState(response.ok ? 'ready' : 'offline'); }
      catch { if (alive) setApiState('waking'); }
    };
    void check(); const timer = window.setInterval(check, 15000);
    return () => { alive = false; window.clearInterval(timer); };
  }, []);
  useEffect(() => { if (toast) { const timer = window.setTimeout(() => setToast(''), 2600); return () => window.clearTimeout(timer); } }, [toast]);

  function changeRole(next: Role) {
    setRole(next);
    setMission(current => record(current, `ロール変更: ${next}`, roleHelp[next], 'access'));
    setToast(`${next}ロールに切り替えました`);
  }
  function createIncident() {
    setMission(current => record({ ...current, incident: !current.incident }, current.incident ? '担当Bの復帰' : 'インシデント: 担当Bが急病で不在', current.incident ? '担当者不在シナリオを解除しました。' : 'B工程が停止。ApproverによるJIT貸与を待っています。', 'system'));
    setToast(mission.incident ? 'インシデントを解除しました' : 'B工程で担当者不在を検知');
  }
  function grantJit() {
    if (role !== 'Approver') return;
    const expires = Date.now() + 5 * 60 * 1000;
    setMission(current => {
      const snapshotState = record(current, 'JIT貸与前スナップショット', '代理変更前の設定を保全しました。', 'access', current.config);
      return record({ ...snapshotState, before: current.before || { ...current.config }, jitExpiresAt: expires }, 'JIT権限を5分貸与', 'Proxyに一時変更権限を発行。期限後は自動的に操作を拒否します。', 'access');
    });
    setToast('JIT権限を5分間貸与しました');
  }
  function applyProxyChange() {
    if (!jitActive) return;
    setMission(current => {
      const config = { ...current.config, retryLimit: Math.min(6, current.config.retryLimit + 1), queueCapacity: Math.min(100, current.config.queueCapacity + 8) };
      return record({ ...current, config }, '代理変更を適用', `retryLimit ${current.config.retryLimit} → ${config.retryLimit}、queueCapacity ${current.config.queueCapacity} → ${config.queueCapacity}`, 'change', config);
    });
    setToast('代理変更を保存し、Before / Afterを記録しました');
  }
  function restoreSnapshot(snapshotId = mission.selectedSnapshot) {
    if (!jitActive) { setToast('復元には有効なProxy JIT権限が必要です'); return; }
    const snapshot = mission.snapshots.find(item => item.id === snapshotId);
    if (!snapshot) return;
    setMission(current => record({ ...current, config: { ...snapshot.config }, incident: false, selectedSnapshot: snapshot.id }, `スナップショットから復元: ${snapshot.title}`, '保存済み設定へ復元しました。差分を監査ログに記録。', 'restore', snapshot.config));
    setToast(`${snapshot.title}へ復元しました`);
  }
  function issueReceipt() {
    const receiptId = `RL-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
    const receipt: Receipt = { id: receiptId, payload: JSON.stringify({ issuer: 'Resilience Lab', receipt: receiptId, phase: 'C / 受付', version: mission.snapshots.length, issued_at: new Date().toISOString() }), issuedAt: Date.now(), version: mission.snapshots.length };
    setMission(current => record({ ...current, receipt, selectedStage: 'C' }, 'C工程 QR控えを発行', `受付控え ${receiptId} を発行しました。QRにはサンプル情報のみ含みます。`, 'receipt'));
    setCopied(false); setToast('C工程のQR控えを発行しました');
  }
  function resetMission() { setMission(freshMission()); setRole('Viewer'); setActiveTab('overview'); setToast('デモ状態を初期化しました'); }
  function openSnapshot(event: EventItem) {
    if (event.snapshotId) { setMission(current => ({ ...current, selectedSnapshot: event.snapshotId! })); setActiveTab('diff'); }
  }
  async function copyReceipt() {
    if (!mission.receipt) return;
    try { await navigator.clipboard.writeText(mission.receipt.payload); setCopied(true); setToast('QR控えデータをコピーしました'); }
    catch { setToast('このブラウザーではコピーできませんでした'); }
  }

  const stageState = (stage: Stage) => {
    if (stage === 'A') return { status: '完了', tone: 'complete', detail: '計画・承認' };
    if (stage === 'B') return mission.incident ? (jitActive ? { status: '代理作業中', tone: 'active', detail: 'JIT権限で引き継ぎ' } : { status: '要対応', tone: 'alert', detail: '担当者不在' }) : { status: '待機中', tone: 'idle', detail: '担当Bの作業' };
    return mission.receipt ? { status: '控え発行済', tone: 'complete', detail: '受付フェーズ' } : { status: mission.incident ? '引き継ぎ待ち' : '準備完了', tone: mission.incident ? 'idle' : 'active', detail: '公開・受付' };
  };
  const remaining = `${String(Math.floor(secondsLeft / 60)).padStart(2, '0')}:${String(secondsLeft % 60).padStart(2, '0')}`;

  return <section className="mission-workbench" aria-label="統合運用ボード">
    <div className="mission-hud">
      <div className="mission-brand"><span className="mission-brand-mark">RL</span><div><b>運用ワークベンチ</b><small>SCENARIO · HANDOFF · RECOVERY</small></div></div>
      <div className={`api-health ${apiState}`}><i />API: {apiState === 'ready' ? 'Ready' : apiState === 'waking' ? 'Waking…' : apiState === 'checking' ? 'Checking…' : 'Offline'}</div>
      <div className={`jit-clock ${jitActive ? 'running' : ''}`}><span>⏳</span><div><small>{jitActive ? 'PROXY ACCESS LEFT' : 'JIT ACCESS'}</small><b>{jitActive ? remaining : '未貸与'}</b></div></div>
      <label className={`role-select role-${role.toLowerCase()}`}><span>ROLE</span><select aria-label="デモロール" value={role} onChange={event => changeRole(event.target.value as Role)}><option>Viewer</option><option>Approver</option><option>Proxy</option></select></label>
      <button className="mission-reset" onClick={resetMission}>リセット <span>↺</span></button>
    </div>
    <div className="mission-intro"><div><span className="mission-kicker">30-SECOND INCIDENT DRILL</span><h2>担当者不在から、<em>安全な引き継ぎ</em>まで。</h2><p>お題を起こす → 権限を期限付きで貸す → 差分を確認 → 控えを発行。</p></div><span className="demo-only">操作はこのデモ内だけ</span></div>
    <div className="mission-layout">
      <div className="mission-stage">
        <div className="stage-head"><div><span className="step-num">MAIN STAGE</span><b>工程・受け渡しボード</b></div><button className={`incident-button ${mission.incident ? 'active' : ''}`} onClick={createIncident}><i>{mission.incident ? '!' : '⚡'}</i>{mission.incident ? 'インシデントを解除' : 'Bさんが急病で不在！'}</button></div>
        <div className="workflow-nodes">{(['A', 'B', 'C'] as Stage[]).map((stage, index) => {
          const state = stageState(stage); const selected = mission.selectedStage === stage;
          return <div className="node-wrap" key={stage}><button className={`workflow-node ${state.tone} ${selected ? 'selected' : ''}`} onClick={() => setMission(current => ({ ...current, selectedStage: stage }))}><span className="node-index">{stage}</span><span className="node-copy"><b>{stage === 'A' ? '計画・承認' : stage === 'B' ? '担当・作業' : '公開・受付'}</b><small>{state.detail}</small></span><span className={`node-status ${state.tone}`}>{state.status}</span><span className="node-chevron">›</span></button>{index < 2 && <div className={`node-connector ${mission.incident && index === 1 ? 'connector-paused' : ''}`}><span>{mission.incident && index === 1 ? '!' : '→'}</span></div>}</div>;
        })}</div>
        <div className="mission-stage-foot"><span><i className={mission.incident ? 'dot-alert' : 'dot-ok'} />{mission.incident ? 'B工程の引き継ぎが必要です' : '工程は正常に進行しています'}</span><button onClick={() => { setActiveTab('overview'); setMission(current => ({ ...current, selectedStage: 'B' })); }}>選択工程の詳細 <b>→</b></button></div>
        <div className="mission-bottom-actions"><div><small>現在のロール</small><b>{role}</b><span>{roleHelp[role]}</span></div><div className="bottom-action-buttons">{role === 'Approver' && mission.incident && <button className="action-primary" onClick={grantJit}>ProxyへJITを5分貸与 <b>→</b></button>}{role === 'Proxy' && jitActive && <button className="action-primary" onClick={applyProxyChange}>代理設定を適用 <b>→</b></button>}{role === 'Proxy' && !jitActive && <span className="locked-action">権限期限切れ · Approverの再承認が必要</span>}<button className="action-secondary" onClick={onOpenExperiment}>並列負荷実験 <b>↗</b></button></div></div>
      </div>
      <aside className="mission-drawer">
        <div className="drawer-top"><div><span className="step-num">DETAILS</span><b>{mission.selectedStage}工程 · {tabNames[activeTab]}</b></div><span className={`role-light ${role.toLowerCase()}`}>{role}</span></div>
        <div className="drawer-tabs">{(Object.keys(tabNames) as Tab[]).map(tab => <button key={tab} className={activeTab === tab ? 'active' : ''} onClick={() => setActiveTab(tab)}>{tabNames[tab]}</button>)}</div>
        <div className="drawer-content">
          {activeTab === 'overview' && <OverviewTab mission={mission} role={role} jitActive={jitActive} onGrant={grantJit} onChange={applyProxyChange} onOpenOps={() => setActiveTab('operations')} onOpenDiff={() => setActiveTab('diff')} />}
          {activeTab === 'diff' && <DiffTab before={before} after={mission.config} snapshots={mission.snapshots} selected={selectedSnapshot} changed={changed} canRestore={jitActive} onSelect={id => setMission(current => ({ ...current, selectedSnapshot: id }))} onRestore={() => restoreSnapshot()} />}
          {activeTab === 'operations' && <OperationsTab receipt={mission.receipt} copied={copied} onIssue={issueReceipt} onCopy={copyReceipt} onOpenExperiment={onOpenExperiment} onOpenRecovery={() => navigate('/recovery')} />}
          {activeTab === 'audit' && <AuditTab events={mission.events} onOpen={openSnapshot} />}
        </div>
      </aside>
    </div>
    <div className="mission-timeline"><div className="timeline-title"><span>REPLAY RIBBON</span><b>変更と復元の履歴</b><small>スナップショットを選ぶと差分を表示</small></div><div className="timeline-ribbon">{mission.events.length ? mission.events.slice(0, 8).map(event => <button key={event.id} className={`timeline-chip ${event.kind} ${event.snapshotId ? 'has-snapshot' : ''}`} onClick={() => openSnapshot(event)} title={event.detail}><i />{event.title}<small>{new Date(event.at).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</small></button>) : <span className="timeline-empty">まだ操作はありません。障害シナリオから始めてください。</span>}</div></div>
    {toast && <div className="mission-toast" role="status"><span>✓</span>{toast}</div>}
  </section>;
}

function OverviewTab({ mission, role, jitActive, onGrant, onChange, onOpenOps, onOpenDiff }: { mission: Mission; role: Role; jitActive: boolean; onGrant: () => void; onChange: () => void; onOpenOps: () => void; onOpenDiff: () => void }) {
  const title = !mission.incident ? 'まず30秒シナリオを起こす' : role === 'Viewer' ? 'Approverへ切り替えて権限を承認' : role === 'Approver' ? 'Proxyへ5分のJIT権限を貸与' : jitActive ? '代理変更を保存して差分を確認' : 'JIT権限が切れています';
  const detail = !mission.incident ? '「Bさんが急病で不在！」を押すと、止まった工程に必要な次の操作を案内します。' : role === 'Viewer' ? 'ロールピッカーをApproverにし、B工程の作業を期限付きで引き継ぎます。' : role === 'Approver' ? '承認後にProxyへ切り替えると、5分間だけ代理変更ができます。' : jitActive ? '再試行上限とキュー容量を調整。Before / Afterに変更を記録します。' : 'Approverに戻り、必要な場合だけ再承認してください。';
  return <><div className="next-step-card"><span className="next-step-label">RECOMMENDED NEXT STEP</span><b>{title}</b><p>{detail}</p>{mission.incident && role === 'Approver' && <button onClick={onGrant}>JITを貸与 <span>→</span></button>}{mission.incident && role === 'Proxy' && jitActive && <button onClick={onChange}>代理変更を適用 <span>→</span></button>}</div><div className="drawer-mini-actions"><button onClick={onOpenDiff}><span>⇄</span><b>Before / After</b><small>変更点 {mission.before ? Object.keys(mission.config).filter(k => mission.before?.[k as keyof Config] !== mission.config[k as keyof Config]).length : 0}件</small></button><button onClick={onOpenOps}><span>⌗</span><b>受付・QR控え</b><small>{mission.receipt ? '控え発行済み' : 'C工程の操作を開く'}</small></button></div><div className="drawer-explain"><b>この体験で見ること</b><p>役割で操作を絞り、期限付きの代理権限と変更履歴をひとつの工程に結びつけます。</p></div></>;
}

function DiffTab({ before, after, snapshots, selected, changed, canRestore, onSelect, onRestore }: { before: Config; after: Config; snapshots: Snapshot[]; selected?: Snapshot; changed: string[]; canRestore: boolean; onSelect: (id: string) => void; onRestore: () => void }) {
  const target = selected?.config || before;
  const fields: [keyof Config, string][] = [['retryLimit', '再試行上限'], ['queueCapacity', '待ち行列容量'], ['maintenanceMode', 'メンテナンスモード']];
  return <><div className="diff-summary"><span>比較対象</span><b>{selected?.title || '変更前スナップショット'} → 現在</b><small>差分 {changed.length} 項目</small></div><div className="diff-pairs">{fields.map(([field, label]) => <div className={`diff-pair ${target[field] !== after[field] ? 'is-changed' : ''}`} key={field}><span>{label}</span><code>{String(target[field])}</code><b>→</b><code>{String(after[field])}</code></div>)}</div><label className="snapshot-select"><span>巻き戻す時点</span><select value={selected?.id || snapshots[0]?.id} onChange={event => onSelect(event.target.value)}>{snapshots.map(snapshot => <option key={snapshot.id} value={snapshot.id}>{snapshot.title} · {new Date(snapshot.createdAt).toLocaleTimeString('ja-JP')}</option>)}</select></label><button className="restore-button" disabled={!canRestore} onClick={onRestore}>選択時点へ復元 <b>↶</b></button>{!canRestore && <p className="permission-hint">復元は有効なProxy JIT権限が必要です。</p>}</>;
}

function OperationsTab({ receipt, copied, onIssue, onCopy, onOpenExperiment, onOpenRecovery }: { receipt: Receipt | null; copied: boolean; onIssue: () => void; onCopy: () => void; onOpenExperiment: () => void; onOpenRecovery: () => void }) {
  return <><div className="ops-section"><div className="ops-section-head"><span className="ops-icon">◈</span><div><b>擬似混雑・並列予約</b><small>予約枠に負荷をかけて保護策を観察</small></div></div><button className="ops-button" onClick={onOpenExperiment}>負荷実験を開く <b>↗</b></button><button className="ops-link" onClick={onOpenRecovery}>スパイク / 瞬断プリセットも見る →</button></div><div className="ops-divider" /><div className="ops-section"><div className="ops-section-head"><span className="ops-icon qr">⌗</span><div><b>C工程 · QR控え</b><small>受付・引き継ぎ用のデモ控え</small></div></div>{receipt ? <div className="qr-receipt"><QRCodeSVG value={receipt.payload} size={144} level="M" includeMargin bgColor="#ffffff" fgColor="#173b35" /><div className="receipt-code">{receipt.id}</div><small>発行 {new Date(receipt.issuedAt).toLocaleString('ja-JP')}</small><button className="copy-receipt" onClick={onCopy}>{copied ? 'コピー済み ✓' : '控えデータをコピー'}</button><span className="qr-demo-note">サンプル情報のみ · 実チケットではありません</span></div> : <div className="qr-placeholder"><span>⌗</span><b>QR控えはまだありません</b><small>サンプル受付IDから発行できます。</small></div>}<button className="ops-button secondary" onClick={onIssue}>{receipt ? '新しい控えを発行' : 'QR控えを発行'} <b>→</b></button></div></>;
}

function AuditTab({ events, onOpen }: { events: EventItem[]; onOpen: (event: EventItem) => void }) {
  if (!events.length) return <div className="audit-empty"><span>◷</span><b>監査イベントはまだありません</b><small>ロール変更・JIT貸与・設定変更が記録されます。</small></div>;
  return <div className="audit-list">{events.slice(0, 18).map(event => <button key={event.id} className={`audit-item ${event.kind}`} onClick={() => onOpen(event)}><span className="audit-dot" /><span className="audit-copy"><b>{event.title}</b><small>{event.detail}</small></span><time>{new Date(event.at).toLocaleTimeString('ja-JP')}</time>{event.snapshotId && <i>差分</i>}</button>)}</div>;
}
