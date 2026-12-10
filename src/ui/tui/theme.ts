export type CellStyle = { color?: string | number; bgColor?: number; bold?: boolean; italic?: boolean; dim?: boolean; inverse?: boolean };

export const defaultTheme = {
  tabActive: { color: 232, bgColor: 80, bold: true }, tabInactive: { color: 245 },
  body: {}, title: { bold: true }, user: { color: 'cyan', bold: true },
  agent: { bold: true }, muted: { dim: true }, divider: { dim: true },
  selection: { inverse: true }, input: { color: 252, bgColor: 236 },
  attachment: { color: 'cyan', bold: true }, warning: { color: 'yellow', bold: true },
  menu: { color: 252, bgColor: 236 }, menuSelected: { bold: true, inverse: true },
  heading1: { color: 'cyan', bold: true }, heading2: { bold: true },
  headingLower: { italic: true }, inlineCode: { color: 'cyan' },
  link: { color: 'cyan' }, quote: { dim: true },
  code: { color: 252, bgColor: 235 }, codeLabel: { dim: true },
  keyword: { color: 'magenta' }, literal: { color: 'magenta' },
  built_in: { color: 'cyan' }, titleSyntax: { color: 'cyan' },
  string: { color: 'green' }, number: { color: 'yellow' },
  comment: { dim: true }, meta: { dim: true }, attr: { color: 'cyan' },
} satisfies Record<string, CellStyle>;

export type StyleRole = keyof typeof defaultTheme;
export type TuiTheme = Readonly<Record<StyleRole, CellStyle>>;

export function terminalStyle(style: CellStyle, color: boolean) {
  const { color: foreground, bgColor, ...attributes } = style;
  return { ...attributes, ...(color && foreground !== undefined ? { color: foreground } : { defaultColor: true }),
    ...(color && bgColor !== undefined ? { bgColor } : { bgDefaultColor: true }) };
}
