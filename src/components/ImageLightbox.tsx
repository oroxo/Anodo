import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Download,
  Maximize2,
  Minimize2,
  RotateCcw,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { formatBytes } from '../utils/format.ts';
import { useI18n } from '../i18n/I18nContext.tsx';

interface ImageLightboxProps {
  src: string;
  name: string;
  mimeType?: string;
  sizeBytes?: number;
  mediaIndex: number;
  mediaCount: number;
  onPrev: () => void;
  onNext: () => void;
  onDownload: () => void;
  onClose: () => void;
}

const MIN_ZOOM = 0.25;
const MAX_ZOOM = 5;
const ZOOM_STEP = 0.25;

function clampZoom(value: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(value * 100) / 100));
}

function clampPan(
  pan: { x: number; y: number },
  zoom: number,
  container: HTMLDivElement | null
): { x: number; y: number } {
  if (zoom <= 1 || !container) return { x: 0, y: 0 };
  const maxX = Math.max(120, (container.clientWidth * (zoom - 1)) / 2 + 120);
  const maxY = Math.max(120, (container.clientHeight * (zoom - 1)) / 2 + 120);
  return {
    x: Math.min(maxX, Math.max(-maxX, pan.x)),
    y: Math.min(maxY, Math.max(-maxY, pan.y)),
  };
}

export function ImageLightbox({
  src,
  name,
  mimeType,
  sizeBytes,
  mediaIndex,
  mediaCount,
  onPrev,
  onNext,
  onDownload,
  onClose,
}: ImageLightboxProps) {
  const { dict } = useI18n();
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const [isNativeFs, setIsNativeFs] = useState(false);

  const overlayRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const pointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const dragStartRef = useRef<{ x: number; y: number; panX: number; panY: number } | null>(null);
  const pinchStartRef = useRef<{ dist: number; zoom: number } | null>(null);

  const resetView = useCallback(() => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }, []);

  // Reset zoom and pan when switching images
  useEffect(() => {
    resetView();
  }, [src, resetView]);

  const applyZoom = useCallback(
    (nextZoom: number) => {
      const clamped = clampZoom(nextZoom);
      setZoom(clamped);
      if (clamped <= 1) {
        setPan({ x: 0, y: 0 });
      } else {
        setPan((prev) => clampPan(prev, clamped, stageRef.current));
      }
    },
    []
  );

  // Wheel zoom (non-passive so background never scrolls)
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.18 : 1 / 1.18;
      setZoom((prev) => {
        const next = clampZoom(prev * factor);
        if (next <= 1) {
          setPan({ x: 0, y: 0 });
        } else {
          setPan((p) => clampPan(p, next, el));
        }
        return next;
      });
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  // Track native browser fullscreen changes
  useEffect(() => {
    const onFsChange = () => {
      setIsNativeFs(Boolean(document.fullscreenElement));
    };
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  // Keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        if (document.fullscreenElement) {
          void document.exitFullscreen().catch(() => {});
        } else {
          onClose();
        }
      } else if (e.key === 'ArrowLeft' && mediaCount > 1) {
        e.preventDefault();
        onPrev();
      } else if (e.key === 'ArrowRight' && mediaCount > 1) {
        e.preventDefault();
        onNext();
      } else if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        applyZoom(zoom + ZOOM_STEP);
      } else if (e.key === '-') {
        e.preventDefault();
        applyZoom(zoom - ZOOM_STEP);
      } else if (e.key === '0') {
        e.preventDefault();
        resetView();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, onPrev, onNext, mediaCount, applyZoom, zoom, resetView]);

  // Lock body scroll while lightbox is open
  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prev;
      if (document.fullscreenElement) {
        void document.exitFullscreen().catch(() => {});
      }
    };
  }, []);

  function toggleNativeFullscreen() {
    if (!overlayRef.current) return;
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => {});
    } else if (typeof overlayRef.current.requestFullscreen === 'function') {
      void overlayRef.current.requestFullscreen().catch(() => {});
    }
  }

  function getPointerDist(a: { x: number; y: number }, b: { x: number; y: number }): number {
    return Math.hypot(a.x - b.x, a.y - b.y);
  }

  function handlePointerDown(e: React.PointerEvent<HTMLDivElement>) {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    e.currentTarget.setPointerCapture(e.pointerId);
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (pointersRef.current.size === 2) {
      const [a, b] = Array.from(pointersRef.current.values());
      pinchStartRef.current = { dist: Math.max(10, getPointerDist(a, b)), zoom };
      dragStartRef.current = null;
      setDragging(false);
    } else if (pointersRef.current.size === 1 && zoom > 1) {
      dragStartRef.current = { x: e.clientX, y: e.clientY, panX: pan.x, panY: pan.y };
      setDragging(true);
    }
  }

  function handlePointerMove(e: React.PointerEvent<HTMLDivElement>) {
    if (!pointersRef.current.has(e.pointerId)) return;
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (pointersRef.current.size === 2 && pinchStartRef.current) {
      const [a, b] = Array.from(pointersRef.current.values());
      const dist = Math.max(10, getPointerDist(a, b));
      const nextZoom = clampZoom(pinchStartRef.current.zoom * (dist / pinchStartRef.current.dist));
      setZoom(nextZoom);
      if (nextZoom <= 1) setPan({ x: 0, y: 0 });
      else setPan((p) => clampPan(p, nextZoom, stageRef.current));
      return;
    }

    if (dragStartRef.current && zoom > 1) {
      const dx = e.clientX - dragStartRef.current.x;
      const dy = e.clientY - dragStartRef.current.y;
      setPan(
        clampPan(
          { x: dragStartRef.current.panX + dx, y: dragStartRef.current.panY + dy },
          zoom,
          stageRef.current
        )
      );
    }
  }

  function handlePointerUp(e: React.PointerEvent<HTMLDivElement>) {
    pointersRef.current.delete(e.pointerId);
    if (pointersRef.current.size < 2) {
      pinchStartRef.current = null;
    }
    if (pointersRef.current.size === 0) {
      dragStartRef.current = null;
      setDragging(false);
    }
  }

  function handleDoubleClick() {
    if (zoom > 1.05) {
      resetView();
    } else {
      applyZoom(2);
    }
  }

  const canNavigate = mediaCount > 1;
  const cursorClass = zoom > 1 ? (dragging ? 'cursor-grabbing' : 'cursor-grab') : 'cursor-zoom-in';

  return (
    <div
      ref={overlayRef}
      role="dialog"
      aria-modal="true"
      aria-label={name}
      className="fixed inset-0 z-[60] bg-[#04060A]/96 backdrop-blur-sm flex flex-col select-none"
    >
      {/* Top Toolbar */}
      <div className="shrink-0 flex items-center justify-between gap-3 px-4 py-3 border-b border-white/[0.08] bg-[#070A0F]/85">
        <div className="min-w-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <span className="text-sm font-medium text-white truncate">{name}</span>
            {canNavigate && (
              <span className="text-xs font-mono tabular-nums text-[#5EEAD4] bg-[#14B8A6]/15 border border-[#14B8A6]/35 px-2 py-0.5 rounded-full shrink-0">
                {mediaIndex + 1} / {mediaCount}
              </span>
            )}
          </div>
          <div className="text-[11px] font-mono tabular-nums text-[#8A96A8] mt-0.5 truncate">
            {mimeType || dict.files.image}
            {typeof sizeBytes === 'number' ? ` · ${formatBytes(sizeBytes)}` : ''}
          </div>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {typeof document !== 'undefined' && document.fullscreenEnabled && (
            <button
              type="button"
              onClick={toggleNativeFullscreen}
              title={isNativeFs ? dict.files.exitFullscreen : dict.files.fullscreen}
              aria-label={isNativeFs ? dict.files.exitFullscreen : dict.files.fullscreen}
              className="p-2 rounded-lg text-[#CBD5E1] hover:text-white hover:bg-slate-800/80 transition-colors"
            >
              {isNativeFs ? <Minimize2 className="w-4 h-4" /> : <Maximize2 className="w-4 h-4" />}
            </button>
          )}
          <button
            type="button"
            onClick={onDownload}
            title={dict.files.downloadFile}
            aria-label={dict.files.downloadFile}
            className="p-2 rounded-lg text-[#CBD5E1] hover:text-white hover:bg-slate-800/80 transition-colors"
          >
            <Download className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={onClose}
            title={dict.files.closeViewer}
            aria-label={dict.files.closeViewer}
            className="p-2 rounded-lg text-[#CBD5E1] hover:text-white hover:bg-slate-800/80 transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
        </div>
      </div>

      {/* Main Zoom/Pan Stage */}
      <div
        ref={stageRef}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onDoubleClick={handleDoubleClick}
        className={`relative flex-1 overflow-hidden flex items-center justify-center touch-none ${cursorClass}`}
      >
        <img
          src={src}
          alt={name}
          draggable={false}
          referrerPolicy="no-referrer"
          style={{
            transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`,
            transition: dragging ? 'none' : 'transform 160ms ease-out',
          }}
          className="max-h-full max-w-full object-contain will-change-transform pointer-events-none"
        />

        {canNavigate && (
          <>
            <button
              type="button"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                onPrev();
              }}
              onDoubleClick={(e) => e.stopPropagation()}
              title={dict.files.prevMedia}
              aria-label={dict.files.prevMedia}
              className="absolute left-3 sm:left-5 top-1/2 -translate-y-1/2 p-2.5 sm:p-3 rounded-full bg-[#0B0F17]/75 border border-slate-700/70 text-white hover:bg-[#14B8A6]/25 hover:border-[#14B8A6]/70 backdrop-blur-md transition-colors shadow-xl"
            >
              <ChevronLeft className="w-6 h-6" />
            </button>
            <button
              type="button"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                onNext();
              }}
              onDoubleClick={(e) => e.stopPropagation()}
              title={dict.files.nextMedia}
              aria-label={dict.files.nextMedia}
              className="absolute right-3 sm:right-5 top-1/2 -translate-y-1/2 p-2.5 sm:p-3 rounded-full bg-[#0B0F17]/75 border border-slate-700/70 text-white hover:bg-[#14B8A6]/25 hover:border-[#14B8A6]/70 backdrop-blur-md transition-colors shadow-xl"
            >
              <ChevronRight className="w-6 h-6" />
            </button>
          </>
        )}
      </div>

      {/* Bottom Zoom Controls Bar */}
      <div className="shrink-0 flex flex-col items-center gap-1.5 px-4 py-3 border-t border-white/[0.08] bg-[#070A0F]/85">
        <div className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-full bg-[#11161F] border border-slate-700/80 shadow-lg">
          <button
            type="button"
            disabled={zoom <= MIN_ZOOM}
            onClick={() => applyZoom(zoom - ZOOM_STEP)}
            title={dict.files.zoomOut}
            aria-label={dict.files.zoomOut}
            className="p-1.5 rounded-full text-[#CBD5E1] hover:text-white hover:bg-slate-800 disabled:opacity-35 transition-colors"
          >
            <ZoomOut className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={resetView}
            title={dict.files.resetZoom}
            className="min-w-[58px] px-2 py-1 text-xs font-mono tabular-nums text-white hover:text-[#5EEAD4] transition-colors"
          >
            {Math.round(zoom * 100)}%
          </button>
          <button
            type="button"
            disabled={zoom >= MAX_ZOOM}
            onClick={() => applyZoom(zoom + ZOOM_STEP)}
            title={dict.files.zoomIn}
            aria-label={dict.files.zoomIn}
            className="p-1.5 rounded-full text-[#CBD5E1] hover:text-white hover:bg-slate-800 disabled:opacity-35 transition-colors"
          >
            <ZoomIn className="w-4 h-4" />
          </button>
          <div className="w-px h-4 bg-slate-700/80 mx-1" aria-hidden="true" />
          <button
            type="button"
            onClick={resetView}
            disabled={zoom === 1 && pan.x === 0 && pan.y === 0}
            title={dict.files.resetZoom}
            aria-label={dict.files.resetZoom}
            className="p-1.5 rounded-full text-[#CBD5E1] hover:text-white hover:bg-slate-800 disabled:opacity-35 transition-colors"
          >
            <RotateCcw className="w-3.5 h-3.5" />
          </button>
        </div>
        <span className="text-[11px] text-[#7C8BA1] hidden sm:inline">
          {dict.files.zoomHint}
        </span>
      </div>
    </div>
  );
}
