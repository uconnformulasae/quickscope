/**
 * The video linked to the open log, kept like the saved graphs.
 *
 * Nothing is uploaded or copied. Electron stores the real path. A browser
 * stores the name and offset on the session, and a handle to the file in
 * IndexedDB, so a reload opens the same file where it already is.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { listSessions, updateSessionVideo, type LocalSession } from './api';
import { rememberAlignment, rememberedAlignment } from './videoAlignmentMemory';
import { dropHeldVideo, heldVideo, holdVideo, updateHeldOffset } from './heldVideo';
import { isVideoFileName, pathForVideoFile } from './video-sync';
import {
  canKeepVideoHandles, deleteVideoHandle, loadVideoHandle, readPermission, requestReadPermission,
  saveVideoHandle, type VideoFileHandle,
} from './videoHandleStore';

export interface VideoLink {
  path: string | null;
  name: string | null;
  offsetSec: number;
  objectUrl: string | null;
}

const EMPTY_LINK: VideoLink = { path: null, name: null, offsetSec: 0, objectUrl: null };

export function useSessionVideo(sessionId: string | null, onError: (message: string) => void) {
  const [link, setLink] = useState<VideoLink>(EMPTY_LINK);
  const [file, setFile] = useState<File | null>(null);
  const [reconnectHandle, setReconnectHandle] = useState<VideoFileHandle | null>(null);
  const linkRef = useRef(link);
  linkRef.current = link;
  const fileRef = useRef(file);
  fileRef.current = file;
  // Bumped on every open, attach and remove, so a slow lookup cannot
  // overwrite a newer choice.
  const epochRef = useRef(0);
  const openSessionRef = useRef<string | null>(null);
  // Bumped on every sync change, so an attach reply cannot undo a newer nudge.
  const offsetEditRef = useRef(0);

  const showFile = useCallback((picked: File, sid: string, offsetSec: number, name: string) => {
    const objectUrl = URL.createObjectURL(picked);
    holdVideo(sid, { file: picked, objectUrl, name, path: null, offsetSec });
    setFile(picked);
    setLink({ path: null, name, offsetSec, objectUrl });
    setReconnectHandle(null);
  }, []);

  useEffect(() => {
    const leaving = openSessionRef.current;
    if (leaving && leaving !== sessionId) {
      const current = linkRef.current;
      holdVideo(leaving, { ...current, file: fileRef.current });
    }
    openSessionRef.current = sessionId;
    const epoch = ++epochRef.current;
    setReconnectHandle(null);

    if (!sessionId) {
      setFile(null);
      setLink(EMPTY_LINK);
      return;
    }
    const kept = heldVideo(sessionId);
    if (kept) {
      setFile(kept.file);
      setLink({ path: kept.path, name: kept.name, offsetSec: kept.offsetSec, objectUrl: kept.objectUrl });
      return;
    }
    setFile(null);
    setLink(EMPTY_LINK);

    const isCurrent = () => epochRef.current === epoch;
    void (async () => {
      const sessions = await listSessions();
      if (!isCurrent()) return;
      const found = sessions.find((item) => item.id === sessionId);
      if (!found) return;
      const offsetSec = found.video_offset_s ?? 0;
      if (found.video_name) rememberAlignment(sessionId, found.video_name, offsetSec);
      if (found.video_path) {
        setLink({ path: found.video_path, name: found.video_name ?? null, offsetSec, objectUrl: null });
        return;
      }
      if (!found.video_name) return;
      const name = found.video_name;
      setLink({ path: null, name, offsetSec, objectUrl: null });
      if (!canKeepVideoHandles()) return;
      const handle = await loadVideoHandle(sessionId);
      if (!handle || !isCurrent()) return;
      if (await readPermission(handle) !== 'granted') {
        if (isCurrent()) setReconnectHandle(handle);
        return;
      }
      const restored = await handle.getFile();
      if (isCurrent()) showFile(restored, sessionId, offsetSec, name);
    })().catch((err) => console.error('Failed to restore linked video:', err));
  }, [sessionId, showFile]);

  const attach = useCallback((picked: File, handle?: VideoFileHandle | null) => {
    if (!isVideoFileName(picked.name) || !sessionId) return;
    const epoch = ++epochRef.current;
    // Without a remembered sync for this file, the server keeps the session's
    // own. The local copy may not have loaded yet, so it is not sent back.
    const knownOffset = rememberedAlignment(sessionId, picked.name);
    const offsetSec = knownOffset ?? linkRef.current.offsetSec;
    const offsetField = knownOffset == null ? {} : { offset_s: knownOffset };
    const offsetEdit = offsetEditRef.current;
    const adoptSavedOffset = (saved: LocalSession) => {
      if (epochRef.current !== epoch || offsetEditRef.current !== offsetEdit) return;
      const savedOffset = saved.video_offset_s ?? 0;
      rememberAlignment(sessionId, picked.name, savedOffset);
      if (savedOffset === linkRef.current.offsetSec) return;
      setLink((prev) => ({ ...prev, offsetSec: savedOffset }));
      updateHeldOffset(sessionId, savedOffset);
    };
    const reportAttachError = (err: unknown) => {
      onError(err instanceof Error ? err.message : 'Failed to attach video');
    };
    const diskPath = pathForVideoFile(picked);
    if (diskPath) {
      holdVideo(sessionId, { file: picked, objectUrl: null, name: picked.name, path: diskPath, offsetSec });
      setFile(picked);
      setLink({ path: diskPath, name: picked.name, offsetSec, objectUrl: null });
      setReconnectHandle(null);
      updateSessionVideo(sessionId, { path: diskPath, ...offsetField }).then(adoptSavedOffset, reportAttachError);
      return;
    }
    showFile(picked, sessionId, offsetSec, picked.name);
    updateSessionVideo(sessionId, { name: picked.name, ...offsetField }).then(adoptSavedOffset, reportAttachError);
    if (!canKeepVideoHandles()) return;
    const remembered = handle ? saveVideoHandle(sessionId, handle) : deleteVideoHandle(sessionId);
    void remembered.catch((err) => console.error('Failed to remember the video file:', err));
  }, [sessionId, showFile, onError]);

  /** Called from a click: the browser only shows its permission prompt for a user gesture. */
  const reconnect = useCallback(async () => {
    const handle = reconnectHandle;
    if (!handle || !sessionId) return;
    const epoch = ++epochRef.current;
    try {
      if (await requestReadPermission(handle) !== 'granted') {
        onError('QuickScope was not allowed to open the video. Attach it again.');
        return;
      }
      const restored = await handle.getFile();
      if (epochRef.current !== epoch) return;
      showFile(restored, sessionId, linkRef.current.offsetSec, linkRef.current.name ?? restored.name);
    } catch (err) {
      console.error('Failed to reconnect video:', err);
      onError('The video file could not be opened. It may have been moved; attach it again.');
    }
  }, [reconnectHandle, sessionId, showFile, onError]);

  const remove = useCallback(() => {
    if (!sessionId) return;
    epochRef.current += 1;
    dropHeldVideo(sessionId);
    setFile(null);
    setLink(EMPTY_LINK);
    setReconnectHandle(null);
    if (canKeepVideoHandles()) {
      void deleteVideoHandle(sessionId).catch((err) => console.error('Failed to forget the video file:', err));
    }
    void updateSessionVideo(sessionId, { path: null, name: null, offset_s: 0 }).catch((err) => {
      onError(err instanceof Error ? err.message : 'Failed to remove video');
    });
  }, [sessionId, onError]);

  const saveOffset = useCallback((offsetSec: number) => {
    offsetEditRef.current += 1;
    setLink((prev) => ({ ...prev, offsetSec }));
    if (!sessionId) return;
    updateHeldOffset(sessionId, offsetSec);
    const videoName = linkRef.current.name;
    if (videoName) rememberAlignment(sessionId, videoName, offsetSec);
    void updateSessionVideo(sessionId, { offset_s: offsetSec }).catch((err) => {
      onError(err instanceof Error ? err.message : 'Failed to save video offset');
    });
  }, [sessionId, onError]);

  return {
    link,
    file,
    needsReconnect: reconnectHandle !== null,
    attach,
    reconnect,
    remove,
    saveOffset,
  };
}
