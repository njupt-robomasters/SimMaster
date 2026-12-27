import type { DragEvent } from 'react';
import type { AppCommandBus } from '@/store/types';

/** Import into the catalog. Only an explicit vehicle selection changes the occupied seat. */
export function robotZipDrop(importRobotZip: AppCommandBus['importRobotZip']) {
  return {
    onDragOver(event: DragEvent<HTMLDivElement>) {
      if (event.dataTransfer.types.includes('Files')) event.preventDefault();
    },
    onDrop(event: DragEvent<HTMLDivElement>) {
      event.preventDefault();
      event.stopPropagation();
      const file = event.dataTransfer.files[0];
      if (file && /[.]zip$/i.test(file.name)) void importRobotZip?.(file);
    },
  };
}
