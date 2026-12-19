/**
 * Dependency-free terminal helpers: ANSI palette, Unicode box-drawing tables, progress bars,
 * sparklines, headers, and structured error formatting.
 * Colors are only emitted when explicitly enabled (e.g. stdout is a TTY and --no-color is not set),
 * so piped output and CI logs stay clean and machine-readable.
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

/** Renders a crisp Unicode box-drawing table. Colors are applied after padding so columns stay aligned. */
export function renderTable(columns: readonly TableColumn[], rows: readonly (readonly TableCell[])[], palette: Palette): string {
  const widths = columns.map((column, index) =>
    rows.reduce((max, row) => Math.max(max, row[index]?.text.length ?? 0), column.header.length),
  );
  const seg = (left: string, mid: string, right: string) =>
    palette.paint('gray', `${left}${widths.map((width) => '─'.repeat(width + 2)).join(mid)}${right}`);
  const sep = palette.paint('gray', '│');
  const pad = (text: string, index: number) => {
    const width = widths[index] ?? text.length;
    return columns[index]?.align === 'right' ? text.padStart(width) : text.padEnd(width);
  };
  const header = `${sep} ${columns.map((column, index) => palette.paint('bold', pad(column.header, index))).join(` ${sep} `)} ${sep}`;
  const body = rows.map((row) =>
    `${sep} ${columns.map((_column, index) => {
      const cell = row[index] ?? { text: '' };
      const padded = pad(cell.text, index);
      return cell.color ? palette.paint(cell.color, padded) : padded;
    }).join(` ${sep} `)} ${sep}`,
  );
  return [seg('┌', '┬', '┐'), header, seg('├', '┼', '┤'), ...body, seg('└', '┴', '┘')].join('\n');
}

/** Renders a proportional block progress bar (e.g. `████████░░░░░░`). */
export function renderBar(value: number, max: number, width: number, color: Color, palette: Palette): string {
  const ratio = max > 0 ? Math.max(0, Math.min(1, value / max)) : 0;
  const filled = Math.round(ratio * width);
  const empty = Math.max(0, width - filled);
  return `${palette.paint(color, '█'.repeat(filled))}${palette.paint('gray', '░'.repeat(empty))}`;
}

/** Renders compact attempt history markers oldest→newest (`✓` pass, `✗` fail, `○` skip). */
export function renderSparkline(statuses: readonly ('PASSED' | 'FAILED' | 'SKIPPED')[], palette: Palette): string {
  return statuses.map((status) => {
    if (status === 'PASSED') return palette.paint('green', '✓');
    if (status === 'FAILED') return palette.paint('red', '✗');
    return palette.paint('gray', '○');
  }).join(' ');
}

/** Renders a clean two-line section header with a subtle horizontal rule. */
export function renderHeader(icon: string, title: string, subtitle: string, palette: Palette): string {
  const plainLen = Math.min(88, Math.max(36, `${icon} ${title} · ${subtitle}`.length + 2));
  const heading = subtitle
    ? `${palette.paint('bold', `${icon} ${title}`)} ${palette.paint('gray', `· ${subtitle}`)}`
    : palette.paint('bold', `${icon} ${title}`);
  return `${heading}\n${palette.paint('gray', '─'.repeat(plainLen))}`;
}

/** Renders an error headline with an optional indented actionable hint. */
export function renderError(message: string, hint: string | undefined, palette: Palette): string {
  const head = `${palette.paint('red', palette.paint('bold', '✖ Error:'))} ${message}`;
  if (!hint) return head;
  const hintLines = hint.split('\n').map((line, index) =>
    index === 0
      ? `  ${palette.paint('cyan', 'Hint:')} ${line}`
      : `        ${line}`,
  );
  return [head, ...hintLines].join('\n');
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
