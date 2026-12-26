import { isDesktopHost } from '../../api/desktop-transport';
import { useId, useState } from 'react';
import { Button, Checkbox, Field, Panel, StatusBanner } from '../../ui';
import { desktopInvoke } from '../../api/desktop-client';
import { flushControlEvidence, flushControlSnapshots } from '../../api/control-journal';
import { flushPerformanceJournal } from '../../api/performance-journal';
import './support-export.css';

export function SupportExport() {
  const descriptionId = useId();
  const [description, setDescription] = useState('');
  const [contact, setContact] = useState('');
  const [hasBundle, setHasBundle] = useState(true);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ error: boolean; message: string } | null>(null);

  async function handoff() {
    flushControlSnapshots();
    await flushPerformanceJournal().catch(() => undefined);
    await flushControlEvidence().catch(() => undefined);
    if (!isDesktopHost()) return null;
    const [gsi, cs2, consoleStatus] = await Promise.all([
      desktopInvoke('gsi_status').catch(() => null),
      desktopInvoke('cs2_host_status').catch(() => null),
      desktopInvoke('cs2_console_status').catch(() => null),
    ]);
    return { gsi, cs2, console: consoleStatus };
  }
  async function save() {
    if (busy) return;
    setBusy(true);
    setResult(null);
    try {
      const desktop = await handoff();
      const response = await fetch('/operator/support-bundle', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ desktop }),
      });
      if (!response.ok) throw new Error('bundle_failed');
      const { exportId } = (await response.json()) as { exportId: string };
      if (isDesktopHost()) {
        const saved = await desktopInvoke('save_support_bundle', { exportId });
        setResult({ error: false, message: saved ? '诊断包已保存。' : '已取消保存诊断包。' });
      } else {
        const link = document.createElement('a');
        link.href = `/operator/support-bundle/${encodeURIComponent(exportId)}/download`;
        link.download = 'mizar-support.zip';
        document.body.append(link);
        link.click();
        link.remove();
        setResult({ error: false, message: '已发起诊断包下载，请在浏览器中确认文件。' });
      }
    } catch {
      setResult({ error: true, message: '诊断包未能保存，请检查存储空间和文件权限后重试。' });
    } finally {
      setBusy(false);
    }
  }
  async function submit() {
    if (busy) return;
    if (!description.trim() && !hasBundle) {
      setResult({ error: true, message: '请填写问题描述或附带诊断信息。' });
      return;
    }
    setBusy(true);
    setResult(null);
    try {
      const desktop = hasBundle ? await handoff() : null;
      const response = await fetch('/operator/feedback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ description, contact, hasBundle, desktop }),
      });
      if (!response.ok) throw new Error('feedback_failed');
      const { reportId } = (await response.json()) as { reportId: string };
      setResult({ error: false, message: `反馈已提交，编号：${reportId}` });
    } catch {
      setResult({ error: true, message: '反馈提交失败，请点击「保存诊断包」并私下交给维护者。' });
    } finally {
      setBusy(false);
    }
  }
  return (
    <Panel id="support-export">
      <h2>反馈问题</h2>
      <p>遇到了问题？告诉我们发生了什么，帮助我们改进 Mizar。</p>
      <div className="mizar-field">
        <label htmlFor={descriptionId}>问题描述</label>
        <textarea
          id={descriptionId}
          rows={5}
          maxLength={2000}
          value={description}
          disabled={busy}
          onChange={(event) => setDescription(event.target.value)}
        />
      </div>
      <Field
        label="联系方式（选填）"
        maxLength={200}
        placeholder="QQ、微信、邮箱或 Telegram"
        value={contact}
        disabled={busy}
        onChange={(event) => setContact(event.target.value)}
      />
      <Checkbox
        label="附带脱敏诊断信息"
        checked={hasBundle}
        disabled={busy}
        onChange={(event) => setHasBundle(event.target.checked)}
      />
      <details>
        <summary>查看包含的信息</summary>
        <p>最近三天的脱敏日志、异常性能窗口、OBS 与观察器日志、运行状态和存储占用摘要。</p>
      </details>
      <p>反馈资料仅用于问题排查，云端原始资料将在约 14 天后自动清理。</p>
      <div className="support-export-actions">
        <Button disabled={busy} onClick={() => void save()}>
          保存诊断包
        </Button>
        <Button variant="primary" loading={busy} onClick={() => void submit()}>
          提交反馈
        </Button>
      </div>
      {result ? (
        <StatusBanner tone={result.error ? 'danger' : 'success'}>{result.message}</StatusBanner>
      ) : null}
    </Panel>
  );
}
