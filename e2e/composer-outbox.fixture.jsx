import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ChatInput } from '../components/ChatInput';
import { BackgroundActivity } from '../components/BackgroundActivity';
import { I18nProvider } from '../hooks/useI18n';
import { useDragDrop } from '../hooks/useDragDrop';
import { captureArchiveDrop } from '../lib/chat-archive-drop';

function Fixture() {
  const input = useRef(null);
  const attachFiles = (files, items = []) => {
    const drop = captureArchiveDrop(files, items);
    const images = drop.files.filter(file => file.type.startsWith('image/'));
    const textFiles = drop.files.filter(file => !file.type.startsWith('image/'));
    if (images.length) input.current.addImages(images);
    if (textFiles.length) void input.current.addTextFiles(textFiles);
    if (drop.archives.length) input.current.addArchives(drop.archives, name => { throw Error(`Could not attach ${name}`); });
  };
  const { handleDragOver, handleDrop } = useDragDrop(attachFiles);
  const [streaming, setStreaming] = useState(true);
  const [pending, setPending] = useState([]);
  const toPiImages = images => images?.map(({ data, mimeType }) => ({ type: 'image', data, mimeType }));
  const refresh = async () => {
    const state = await (await fetch('/state')).json();
    setStreaming(state.isStreaming); setPending(state.queuedMessages.pending);
  };
  const command = async body => {
    const response = await fetch('/command', { method: 'POST', body: JSON.stringify(body) });
    const result = await response.json();
    if (!response.ok) throw Error(result.error);
    await refresh();
    return result.data;
  };
  useEffect(() => {
    const events = new EventSource('/events');
    events.onmessage = () => void refresh();
    void refresh();
    return () => events.close();
  }, []);
  window.__fixture = { command, refresh, finish: () => fetch('/finish', { method: 'POST' }).then(refresh) };
  const prompt = (message, streamingBehavior, images) => void command({ type: 'prompt', message, streamingBehavior, images: toPiImages(images) });
  return <I18nProvider><main onDragOver={handleDragOver} onDrop={handleDrop} style={{ maxWidth: 860, margin: 'auto', paddingTop: 120 }}>
    <div style={{ height: 160, padding: '0 32px', color: 'var(--text-dim)', fontSize: 14 }}>正在处理当前任务…</div>
    <ChatInput ref={input} draftKey="outbox-fixture" isStreaming={streaming} onAbort={() => void command({ type: 'abort' })}
      activity={<BackgroundActivity currentId="current" sessions={[
        { id: 'other', name: '整理更新说明', cwd: '/demo/Pi' },
        { id: 'photos', name: '导出相册缩略图', cwd: '/demo/照片工具' },
      ]} onOpenSession={id => { window.openedActivity = id; }} onRetry={text => input.current.insertText(text)} />}
      onSend={(message, images) => prompt(message, undefined, images)}
      onFollowUp={(message, images) => void command({ type: 'queue_composer', message, images: toPiImages(images) })}
      onSteer={(message, images) => prompt(message, 'steer', images)}
      onPromptWithStreamingBehavior={prompt}
      slashCommands={[{ name: 'review', description: 'Review changes', source: 'extension' }]}
      onAttachFiles={attachFiles}
      queuedMessages={{ steering: [], followUp: [], pending }}
      onQueuedMessageAction={async (id, action) => {
        const { item } = await command({ type: action === 'send' ? 'send_composer_message' : 'take_composer_message', id });
        if (action === 'edit' && item) input.current.restoreSubmission(item.message, item.images, 'outbox-fixture');
      }}
      thinkingLevel="high" onThinkingLevelChange={() => {}} onToolPresetChange={() => {}} toolPreset="configured"
      model={{ provider: 'fixture', modelId: 'fixture-model' }} modelList={[{ id: 'fixture-model', name: 'Fixture model', provider: 'fixture' }]}
    />
  </main></I18nProvider>;
}
createRoot(document.getElementById('root')).render(<Fixture />);
