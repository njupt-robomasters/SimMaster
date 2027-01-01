import type { MouseEvent } from 'react';

export function scoreRegion(x: number, width: number): 'red-score' | 'blue-score' | 'rounds' {
  const nx = width > 0 ? x / width : 0.5;
  return nx < 0.28 ? 'red-score' : nx > 0.72 ? 'blue-score' : 'rounds';
}

function halfRegion<Region extends string>(red: Region, blue: Region) {
  return (x: number, width: number) => x >= width * 0.5 ? blue : red;
}

export const controlRegion = halfRegion('red-control', 'blue-control');
export const goldRegion = halfRegion('red-gold', 'blue-gold');

export function plateMenuHandler<Region extends string>(
  canEdit: boolean,
  onEdit: ((region: Region, bounds: DOMRect) => void) | undefined,
  hitTest: (x: number, width: number) => Region,
) {
  return (event: MouseEvent<SVGSVGElement>) => {
    if (!canEdit || !onEdit) return;
    event.preventDefault();
    const bounds = event.currentTarget.getBoundingClientRect();
    onEdit(hitTest(event.clientX - bounds.left, bounds.width), bounds);
  };
}
