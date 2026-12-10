import * as React from 'react';
import { dataUrlForImage, MAX_LOCAL_AGENT_IMAGE_BYTES, validateLocalAgentImages, type LocalAgentImageAttachment } from '../core/local-agent-runs.ts';
import { ImageLightbox } from './dsh-primitives.tsx';
import { localAgentImageUrls } from './local-agent-runs-client.ts';
import type { Translate } from './settings-copy.ts';

export function useImageAttachments(disabled: boolean) {
  const [images, setImages] = React.useState<LocalAgentImageAttachment[]>([]);
  const [imageError, setError] = React.useState(false);
  const [readingImages, setReading] = React.useState(false);
  const epoch = React.useRef(0);
  const pending = React.useRef(0);
  const clear = () => { epoch.current++; setImages([]); setError(false); };
  const remove = (index: number) => { setImages(current => current.filter((_, i) => i !== index)); setError(false); };
  const addImages = async (files: File[]) => {
    if (!files.length || disabled) return;
    if (files.length > 5 || files.some(file => !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(file.type) || file.size > MAX_LOCAL_AGENT_IMAGE_BYTES || !file.size)) { setError(true); return; }
    const generation = epoch.current; pending.current++; setReading(true);
    try {
      const next = await Promise.all(files.map(file => new Promise<LocalAgentImageAttachment>((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(new Error('read_failed'));
        reader.onload = () => { const data = typeof reader.result === 'string' ? reader.result.split(',')[1] : undefined; if (!data) reject(new Error('read_failed')); else resolve({ name: file.name, mimeType: file.type, dataBase64: data }); };
        reader.readAsDataURL(file);
      })));
      if (generation === epoch.current) setImages(current => { try { const combined = [...current]; for (const image of next) if (!combined.some(existing => existing.mimeType === image.mimeType && existing.dataBase64 === image.dataBase64)) combined.push(image); const validated = validateLocalAgentImages(combined); setError(false); return validated; } catch { setError(true); return current; } });
    } catch { if (generation === epoch.current) setError(true); } finally { pending.current--; setReading(pending.current > 0); }
  };
  const onPaste = (event: React.ClipboardEvent) => {
    const items = Array.from(event.clipboardData.items).filter(item => item.kind === 'file' && item.type.startsWith('image/')).map(item => item.getAsFile()).filter((file): file is File => Boolean(file));
    void addImages(items.length ? items : Array.from(event.clipboardData.files).filter(file => file.type.startsWith('image/')));
  };
  const onDrop = (event: React.DragEvent) => { if (!disabled && event.dataTransfer.files.length) { event.preventDefault(); void addImages(Array.from(event.dataTransfer.files)); } };
  return { images, imageError, readingImages, addImages, onPaste, onDrop, clear, remove };
}

export function ImageStrip({ images, t, onRemove, runId }: { images: LocalAgentImageAttachment[]; t: Translate; onRemove?: (index: number) => void; runId?: string }) {
  const [preview, setPreview] = React.useState<LocalAgentImageAttachment | null>(null);
  const [fallback, setFallback] = React.useState<Set<string>>(() => new Set());
  const labels = React.useMemo(() => ({ dialog: t('localAgentsImagePreview'), close: t('localAgentsImageClose') }), [t]);
  const src = (image: LocalAgentImageAttachment) => image.dataBase64 ? dataUrlForImage(image) : runId && image.id ? (localAgentImageUrls(runId, image.id)[fallback.has(image.id) ? 1 : 0] ?? '') : '';
  return <><style>{`.dtr-sv-images{display:flex;flex-wrap:wrap;gap:8px;margin:6px 0}.dtr-sv-image{position:relative;display:inline-flex}.dtr-sv-image-preview{padding:0;border:0;background:transparent;cursor:pointer}.dtr-sv-image-remove{position:absolute;right:-5px;top:-5px;border:0;border-radius:50%;cursor:pointer}`}</style><div className="dtr-sv-images">{images.map((image, index) => <div className="dtr-sv-image" key={image.id ?? index}>
    <button type="button" className="dtr-sv-image-preview" onClick={() => setPreview(image)} aria-label={labels.dialog}><img src={src(image)} onError={() => { if (image.id) setFallback(current => new Set(current).add(image.id!)); }} alt={image.name ?? labels.dialog} style={{ width: 64, height: 64, objectFit: 'cover', borderRadius: 8 }} /></button>
    {onRemove && <button type="button" className="dtr-sv-image-remove" aria-label={t('localAgentsImageRemove')} onClick={() => onRemove(index)}>×</button>}
  </div>)}</div>{preview && <div onErrorCapture={event => { if (event.target instanceof HTMLImageElement && preview.id && !fallback.has(preview.id)) setFallback(current => new Set(current).add(preview.id!)); }}><ImageLightbox src={src(preview)} alt={preview.name ?? labels.dialog} labels={labels} onClose={() => setPreview(null)} /></div>}</>;
}
