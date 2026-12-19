/**
 * Dependency-free terminal helpers: ANSI palette + ASCII table renderer.
 * Colors are only emitted when explicitly enabled (e.g. stdout is a TTY), so piped
 * output and CI logs stay clean and machine-readable.
 */

export type Color = 'bold' | 'dim' | 'red' | 'green' | 'yellow' | 'blue' | 'magenta' | 'cyan' | 'gray';

export interface Palette {
  readonly enabled: boolean;
  paint(color: Color, text: string): string;
}

const CODES: Readonly<Record<Color, string>> = {
  bold: '1',
  dim: '2',
  red: '31',
  green: '32',
  yellow: '33',
  blue: '34',
  magenta: '35',
  cyan: '36',
  gray: '90',
};

export function createPalette(enabled: boolean): Palette {
  return {
    enabled,
    paint: (color, text) => (enabled ? `\x1b[${CODES[color]}m${text}\x1b[0m` : text),
  };
}

export function truncate(value: string, max: number): string {
  if (value.length <= max) return value;
  return `${value.slice(0, Math.max(0, max - 1))}…`;
}

export type Align = 'left' | 'right';

export interface TableColumn {
  readonly header: string;
  readonly align?: Align;
}

export interface TableCell {
  readonly text: string;
  readonly color?: Color;
}

/** Renders a classic `+---+` ASCII table. Cell colors are applied after padding so widths stay aligned. */
export function renderTable(columns: readonly TableColumn[], rows: readonly (readonly TableCell[])[], palette: Palette): string {
  const widths = columns.map((column, index) =>
    rows.reduce((max, row) => Math.max(max, row[index]?.text.length ?? 0), column.header.length),
  );
  const border = `+${widths.map((width) => '-'.repeat(width + 2)).join('+')}+`;
  const pad = (text: string, index: number) => {
    const width = widths[index] ?? text.length;
    return columns[index]?.align === 'right' ? text.padStart(width) : text.padEnd(width);
  };
  const header = `| ${columns.map((column, index) => palette.paint('bold', pad(column.header, index))).join(' | ')} |`;
  const body = rows.map((row) =>
    `| ${columns.map((_column, index) => {
      const cell = row[index] ?? { text: '' };
      const padded = pad(cell.text, index);
      return cell.color ? palette.paint(cell.color, padded) : padded;
    }).join(' | ')} |`,
  );
  return [border, header, border, ...body, border].join('\n');
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const totalSeconds = ms / 1000;
  if (totalSeconds < 60) return `${totalSeconds.toFixed(totalSeconds < 10 ? 2 : 1)}s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const seconds = Math.round(totalSeconds % 60);
  if (totalMinutes < 60) return `${totalMinutes}m ${seconds}s`;
  const hours = Math.floor(totalMinutes / 60);
  return `${hours}h ${totalMinutes % 60}m`;
}

export function formatPercent(ratio: number, digits = 0): string {
  return `${(ratio * 100).toFixed(digits)}%`;
}

export function escapeMarkdownCell(value: string): string {
  return value.replaceAll('|', '\\|').replace(/\r?\n/g, ' ');
}
