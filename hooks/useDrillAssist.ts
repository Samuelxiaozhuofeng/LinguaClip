// 开口练单卡异步辅助 hook：语音识别（drillTranscribe）、订阅本机小模型后台安装进度、切云端与 AI 点评（commentOn / saveComment）。
// 切卡或卸载自动中止识别与 AI 点评请求（模型后台安装由 utils/speakAsrInstall.ts 单例持有，不随切卡取消）；第一次走云端识别时一句话提示录音上传。
import { useCallback, useEffect, useRef, useState } from 'react';
import type { DrillAsrState, DrillComment, DrillItem } from '../utils/speakDrill/contract';
import { speakDrill } from '../utils/speakDrill';
import { speakAsr } from '../utils/speakAsr';
import { speakAsrInstall } from '../utils/speakAsrInstall';
import { getTranscribeConfig } from '../utils/transcribeConfig';
import type { AiStatus, AsrStatus, ModelInstallState } from '../components/SpeakDrillFlip';

const CLOUD_NOTICED_KEY = 'linguaclip_drill_cloud_noticed';

export interface UseDrillAssistOptions {
  item: DrillItem;
  cardSig: string;
  asr: DrillAsrState;
  onAsrChange: () => void;
  onToast: (msg: string) => void;
  switchedCloudToastText: string;
}

export interface DrillAssistState {
  asrStatus: AsrStatus;
  asrText: string;
  aiStatus: AiStatus;
  aiComment: DrillComment | null;
  aiSaved: boolean;
  cloudNotice: 'generic' | 'bailian' | null;
  install: ModelInstallState;
  runAsr: (wav: Uint8Array) => void;
  clearAsr: () => void;
  clearAi: () => void;
  cancelAll: () => void;
  requestAiComment: (saidText: string) => Promise<void>;
  saveAiComment: () => void;
  installBaseModel: () => void;
  useCloud: () => void;
}

export function useDrillAssist(opts: UseDrillAssistOptions): DrillAssistState {
  const [asrStatus, setAsrStatus] = useState<AsrStatus>('idle');
  const [asrText, setAsrText] = useState('');
  const [aiStatus, setAiStatus] = useState<AiStatus>('idle');
  const [aiComment, setAiComment] = useState<DrillComment | null>(null);
  const [aiSaved, setAiSaved] = useState(false);
  const [cloudNotice, setCloudNotice] = useState<'generic' | 'bailian' | null>(null);
  const [install, setInstall] = useState<ModelInstallState>(() => {
    const s = speakAsrInstall.getState();
    return { running: s.running, pct: s.pct, error: s.error };
  });

  const mountedRef = useRef(true);
  const optsRef = useRef(opts);
  optsRef.current = opts;
  const aiStatusRef = useRef(aiStatus);
  aiStatusRef.current = aiStatus;
  const aiCommentRef = useRef(aiComment);
  aiCommentRef.current = aiComment;
  const aiSavedRef = useRef(aiSaved);
  aiSavedRef.current = aiSaved;

  const asrAbortRef = useRef<AbortController | null>(null);
  const asrSeqRef = useRef(0);
  const aiAbortRef = useRef<AbortController | null>(null);
  const aiSeqRef = useRef(0);

  const cancelAsr = useCallback(() => {
    asrSeqRef.current += 1;
    asrAbortRef.current?.abort();
    asrAbortRef.current = null;
  }, []);

  const cancelAi = useCallback(() => {
    aiSeqRef.current += 1;
    aiAbortRef.current?.abort();
    aiAbortRef.current = null;
  }, []);

  const cancelAll = useCallback(() => {
    cancelAsr();
    cancelAi();
  }, [cancelAi, cancelAsr]);

  const clearAsr = useCallback(() => {
    cancelAsr();
    setAsrStatus('idle');
    setAsrText('');
  }, [cancelAsr]);

  const clearAi = useCallback(() => {
    cancelAi();
    setAiStatus('idle');
    setAiComment(null);
    setAiSaved(false);
  }, [cancelAi]);

  // 切卡时中止识别和 AI 点评并重置（后台模型安装进度跨卡保留）
  useEffect(() => {
    cancelAll();
    setAsrStatus('idle');
    setAsrText('');
    setAiStatus('idle');
    setAiComment(null);
    setAiSaved(false);
    setCloudNotice(null);
    return cancelAll;
  }, [opts.cardSig, cancelAll]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cancelAll();
    };
  }, [cancelAll]);

  useEffect(() => {
    const sync = (s: { running: boolean; pct: number; error: boolean }) => {
      if (mountedRef.current) setInstall({ running: s.running, pct: s.pct, error: s.error });
    };
    sync(speakAsrInstall.getState());
    return speakAsrInstall.subscribe(sync);
  }, []);

  const maybeNotifyCloudUpload = useCallback(() => {
    if (optsRef.current.asr.engine !== 'cloud') return;
    try {
      if (localStorage.getItem(CLOUD_NOTICED_KEY)) return;
      localStorage.setItem(CLOUD_NOTICED_KEY, '1');
    } catch { /* ignore */ }
    const cfg = getTranscribeConfig();
    setCloudNotice(cfg.mode === 'bailian' ? 'bailian' : 'generic');
  }, []);

  const runAsr = useCallback((wav: Uint8Array) => {
    cancelAsr();
    if (optsRef.current.asr.engine === 'none') {
      setAsrStatus('idle');
      setAsrText('');
      return;
    }
    maybeNotifyCloudUpload();
    const seq = ++asrSeqRef.current;
    const ac = new AbortController();
    asrAbortRef.current = ac;
    setAsrStatus('loading');
    setAsrText('');
    speakAsr.drillTranscribe(wav, optsRef.current.item.lang, ac.signal).then(
      text => {
        if (!mountedRef.current || asrSeqRef.current !== seq) return;
        setAsrText((text ?? '').trim());
        setAsrStatus('done');
      },
      err => {
        if (!mountedRef.current || asrSeqRef.current !== seq || ac.signal.aborted) return;
        console.error(err);
        setAsrStatus('error');
      },
    );
  }, [cancelAsr, maybeNotifyCloudUpload]);

  const requestAiComment = useCallback(async (saidText: string) => {
    if (aiStatusRef.current === 'loading' || aiStatusRef.current === 'done') return;
    cancelAi();
    const seq = ++aiSeqRef.current;
    const ac = new AbortController();
    aiAbortRef.current = ac;
    setAiStatus('loading');
    try {
      const res = await speakDrill.commentOn(optsRef.current.item, saidText, ac.signal);
      if (!mountedRef.current || aiSeqRef.current !== seq) return;
      setAiComment(res);
      setAiStatus('done');
    } catch (err) {
      if (!mountedRef.current || aiSeqRef.current !== seq || ac.signal.aborted) return;
      console.error(err);
      setAiStatus('error');
    }
  }, [cancelAi]);

  const saveAiComment = useCallback(() => {
    const comment = aiCommentRef.current;
    if (!comment || aiSavedRef.current) return;
    setAiSaved(true);
    void speakDrill.saveComment(optsRef.current.item, comment).catch(e => {
      console.error(e);
      if (mountedRef.current) setAiSaved(false);
    });
  }, []);

  const installBaseModel = useCallback(() => {
    void speakAsrInstall.start();
  }, []);

  const useCloud = useCallback(() => {
    speakAsr.setDrillUseCloud(true);
    optsRef.current.onToast(optsRef.current.switchedCloudToastText);
    optsRef.current.onAsrChange();
  }, []);

  return {
    asrStatus,
    asrText,
    aiStatus,
    aiComment,
    aiSaved,
    cloudNotice,
    install,
    runAsr,
    clearAsr,
    clearAi,
    cancelAll,
    requestAiComment,
    saveAiComment,
    installBaseModel,
    useCloud,
  };
}
