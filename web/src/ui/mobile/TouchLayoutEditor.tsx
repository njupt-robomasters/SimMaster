import type { RobotControllerActionSpec } from '@/contracts';
import type { StageSize } from './handheldLayout';
import { HandheldLayoutEditor } from './HandheldLayoutEditor';

export interface TouchLayoutEditorProps {
  open: boolean;
  onClose: () => void;
  viewportSize?: StageSize;
  actions?: readonly RobotControllerActionSpec[];
}

/** Unified touch layout editor shared by phone and tablet surfaces. */
export function TouchLayoutEditor({ open, onClose, viewportSize, actions }: TouchLayoutEditorProps) {
  if (!open) return null;
  return <HandheldLayoutEditor onClose={onClose} viewportSize={viewportSize} actions={actions} />;
}
