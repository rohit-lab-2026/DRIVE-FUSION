import { Archive, File as FileIcon, FileText, Film, Image as ImageIcon, Music } from 'lucide-react';

export function formatSize(bytes = 0) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) { value /= 1024; i += 1; }
  return `${value >= 10 ? value.toFixed(0) : value.toFixed(1)} ${units[i]}`;
}

export function formatDate(value) {
  return new Date(value).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

export function iconFor(file) {
  const type = file.mimeType || '';
  const name = file.name.toLowerCase();
  if (type.startsWith('image/')) return { Icon: ImageIcon, tone: 'purple' };
  if (type.startsWith('video/')) return { Icon: Film, tone: 'pink' };
  if (type.startsWith('audio/')) return { Icon: Music, tone: 'green' };
  if (type === 'application/pdf' || type.startsWith('text/') || /\.(docx?|txt|md|pptx?|xlsx?|csv)$/.test(name)) return { Icon: FileText, tone: 'blue' };
  if (/\.(zip|rar|7z|tar|gz)$/.test(name)) return { Icon: Archive, tone: 'orange' };
  return { Icon: FileIcon, tone: 'blue' };
}

