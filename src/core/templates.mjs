/**
 * Built-in page presets.
 *
 * Deli 3427 is a 16K single-line letter pad. Official Deli/procurement specs
 * list 266 × 190 mm, 70 g, 20 sheets, single line, 24 lines/page. The earlier
 * ruler photo was measured as ≈265 mm high, which was 1 mm short of official.
 * v1.4.12 uses the official width=190, height=266. The ink margins are not
 * officially published; the current margins are the empirically corrected
 * printing area from the real-machine tests (do not treat them as official
 * manufacturer margins): left=10.9, right=9.1, top=34.42.
 * To keep the previous line positions unchanged when height goes 265→266,
 * bottom increases 13.86→14.86. innerWidth stays170, innerHeight216.72,
 * lineHeight9.03 for24 lines. First baseline41.1925mm, last248.8825mm.
 * Keep the dynamic origin (current pen at G10 confirm), no fixed reference,
 * no G53 and no timed homing movement.
 */
export const BUILTIN_TEMPLATE_DEFS = [
  {
    name: '得力 3427 单线信稿纸',
    width: 190, height: 266, left: 10.9, right: 9.1, top: 34.42, bottom: 14.86,
    lineMode: 'lines', lineCount: 24, fontSizePercent: 100, charSpacing: 1
  },
  { name: 'A4 普通边距', width: 209, height: 296, left: 31.8, right: 31.8, top: 25.4, bottom: 25.4, lineMode: 'lines', lineCount: 20, fontSizePercent: 95, charSpacing: 1 },
  { name: 'A4 窄边距', width: 209, height: 296, left: 12.7, right: 12.7, top: 12.7, bottom: 12.7, lineMode: 'lines', lineCount: 20, fontSizePercent: 95, charSpacing: 1 },
  { name: 'A4 适中边距', width: 209, height: 296, left: 19.1, right: 19.1, top: 25.4, bottom: 25.4, lineMode: 'lines', lineCount: 20, fontSizePercent: 95, charSpacing: 1 },
  { name: 'A4 宽边距', width: 209, height: 296, left: 50.8, right: 50.8, top: 25.4, bottom: 25.4, lineMode: 'lines', lineCount: 20, fontSizePercent: 95, charSpacing: 1 },
  { name: '16开 普通边距', width: 183, height: 259, left: 31.8, right: 31.8, top: 25.4, bottom: 25.4, lineMode: 'lines', lineCount: 20, fontSizePercent: 95, charSpacing: 1 },
  { name: '16开 窄边距', width: 183, height: 259, left: 12.7, right: 12.7, top: 12.7, bottom: 12.7, lineMode: 'lines', lineCount: 20, fontSizePercent: 95, charSpacing: 1 },
  { name: 'A5 窄边距', width: 148, height: 210, left: 12, right: 12, top: 16, bottom: 16, lineMode: 'lines', lineCount: 18, fontSizePercent: 95, charSpacing: 1 }
];
