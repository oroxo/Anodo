import React, { useEffect, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronUp,
  Columns2,
  Maximize2,
  Minimize2,
  X,
} from 'lucide-react';
import { useI18n } from '../../i18n/I18nContext.tsx';

export const GLASS_TOOLTIP_STYLE: React.CSSProperties = {
  backgroundColor: 'rgba(14, 21, 33, 0.86)',
  border: '1px solid rgba(255, 255, 255, 0.14)',
  borderRadius: 12,
  boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.1), 0 14px 32px rgba(0,0,0,0.55)',
  backdropFilter: 'blur(16px)',
  WebkitBackdropFilter: 'blur(16px)',
  fontSize: 12,
  fontFamily: 'JetBrains Mono',
  color: '#E8EEF7',
};

interface GrowingChartFrameProps {
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  legend?: React.ReactNode;
  footer?: React.ReactNode;
  /** Default chart viewport height in pixels */
  defaultHeight?: number;
  minHeight?: number;
  maxHeight?: number;
  /** Step in pixels when clicking grow/shrink buttons */
  step?: number;
  /** Optional class applied to the outer card (e.g. xl:col-span-2) */
  className?: string;
  /** Compact variant for embedded charts (e.g. inside LAN host cards) */
  compact?: boolean;
  /** Allow toggling full-width span inside parent grid */
  allowWideToggle?: boolean;
  wide?: boolean;
  onToggleWide?: () => void;
  /** Children receive the active chart height in px so Recharts fills smoothly */
  children: (heightPx: number, isFullscreen: boolean) => React.ReactNode;
}

export function GrowingChartFrame({
  title,
  subtitle,
  legend,
  footer,
  defaultHeight = 290,
  minHeight = 140,
  maxHeight = 680,
  step = 90,
  className = '',
  compact = false,
  allowWideToggle = false,
  wide = false,
  onToggleWide,
  children,
}: GrowingChartFrameProps) {
  const { dict } = useI18n();
  const [height, setHeight] = useState(defaultHeight);
  const [fullscreen, setFullscreen] = useState(false);
  const [dragging, setDragging] = useState(false);
  const dragStartRef = useRef<{ y: number; h: number } | null>(null);

  useEffect(() => {
    if (!fullscreen) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        setFullscreen(false);
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [fullscreen]);

  useEffect(() => {
    if (!dragging) return;
    function handleMove(e: PointerEvent) {
      if (!dragStartRef.current) return;
      const delta = e.clientY - dragStartRef.current.y;
      const next = Math.max(minHeight, Math.min(maxHeight, Math.round(dragStartRef.current.h + delta)));
      setHeight(next);
    }
    function handleUp() {
      setDragging(false);
      dragStartRef.current = null;
    }
    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', handleUp);
    return () => {
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', handleUp);
    };
  }, [dragging, minHeight, maxHeight]);

  function startDrag(e: React.PointerEvent) {
    e.preventDefault();
    dragStartRef.current = { y: e.clientY, h: height };
    setDragging(true);
  }

  function growHeight() {
    setHeight((h) => Math.min(maxHeight, h + step));
  }

  function shrinkHeight() {
    setHeight((h) => Math.max(minHeight, h - step));
  }

  const controls = (
    <div className="flex items-center gap-1 shrink-0">
      {!fullscreen && (
        <>
          <button
            type="button"
            disabled={height <= minHeight}
            onClick={shrinkHeight}
            title={dict.chartUi.shrink}
            aria-label={dict.chartUi.shrink}
            className="p-1.5 rounded-lg text-[#8A96A8] hover:text-white hover:bg-white/[0.08] disabled:opacity-35 transition-colors"
          >
            <ChevronUp className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            disabled={height >= maxHeight}
            onClick={growHeight}
            title={dict.chartUi.grow}
            aria-label={dict.chartUi.grow}
            className="p-1.5 rounded-lg text-[#8A96A8] hover:text-white hover:bg-white/[0.08] disabled:opacity-35 transition-colors"
          >
            <ChevronDown className="w-3.5 h-3.5" />
          </button>
          {allowWideToggle && onToggleWide && (
            <button
              type="button"
              onClick={onToggleWide}
              title={wide ? dict.chartUi.restoreWidth : dict.chartUi.expandWidth}
              aria-label={wide ? dict.chartUi.restoreWidth : dict.chartUi.expandWidth}
              className={`hidden xl:inline-flex p-1.5 rounded-lg transition-colors ${
                wide
                  ? 'text-[#5EEAD4] bg-[#14B8A6]/15 hover:bg-[#14B8A6]/25'
                  : 'text-[#8A96A8] hover:text-white hover:bg-white/[0.08]'
              }`}
            >
              <Columns2 className="w-3.5 h-3.5" />
            </button>
          )}
        </>
      )}
      <button
        type="button"
        onClick={() => setFullscreen((v) => !v)}
        title={fullscreen ? dict.chartUi.closeFullscreen : dict.chartUi.fullscreen}
        aria-label={fullscreen ? dict.chartUi.closeFullscreen : dict.chartUi.fullscreen}
        className="p-1.5 rounded-lg text-[#8A96A8] hover:text-white hover:bg-white/[0.08] transition-colors"
      >
        {fullscreen ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
      </button>
    </div>
  );

  const cardSurface = compact
    ? 'glass-subtle rounded-xl p-3.5 flex flex-col gap-2.5'
    : 'surface-card rounded-2xl p-6 flex flex-col gap-4';

  const cardContent = (isModal: boolean) => (
    <div
      className={
        isModal
          ? 'surface-elevated w-full max-w-6xl max-h-[90vh] rounded-2xl p-6 sm:p-7 flex flex-col gap-5'
          : `${cardSurface} ${className}`
      }
      onClick={isModal ? (e) => e.stopPropagation() : undefined}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className={compact ? 'text-xs font-medium text-[#CBD5E1]' : 'text-base font-semibold text-white'}>
            {title}
          </div>
          {subtitle && (
            <div className="text-xs text-[#8A96A8] mt-0.5 truncate">{subtitle}</div>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {legend}
          {controls}
          {isModal && (
            <button
              type="button"
              onClick={() => setFullscreen(false)}
              aria-label={dict.common.close}
              className="p-1.5 rounded-lg text-[#8A96A8] hover:text-white hover:bg-white/[0.08] transition-colors"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>
      </div>

      <div
        className={`w-full relative ${dragging ? 'select-none' : ''}`}
        style={{
          height: isModal ? 'clamp(340px, 60vh, 620px)' : `${height}px`,
          transition: dragging ? 'none' : 'height 260ms cubic-bezier(0.16, 1, 0.3, 1)',
        }}
      >
        {children(isModal ? 480 : height, isModal)}
      </div>

      {footer && <div className="pt-3 border-t border-white/[0.08]">{footer}</div>}

      {!isModal && (
        <div
          role="separator"
          aria-orientation="horizontal"
          title={dict.chartUi.dragHint}
          onPointerDown={startDrag}
          onDoubleClick={() => setHeight(defaultHeight)}
          className={`-mb-2 mt-0.5 flex items-center justify-center py-1 cursor-ns-resize group select-none ${
            compact ? '-mb-1' : ''
          }`}
        >
          <span
            className={`block h-1 rounded-full transition-all duration-150 ${
              dragging
                ? 'w-16 bg-[#5EEAD4]/80'
                : 'w-10 bg-white/[0.12] group-hover:w-14 group-hover:bg-[#5EEAD4]/55'
            }`}
          />
        </div>
      )}
    </div>
  );

  return (
    <>
      {cardContent(false)}
      {fullscreen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 sm:p-6 bg-black/70 backdrop-blur-md"
          onClick={() => setFullscreen(false)}
        >
          {cardContent(true)}
        </div>
      )}
    </>
  );
}
