/** `strings`（mod 42）是类型感知模式：字符串值与表头一律加引号，数值/布尔裸写；
 *  类型分流在 formatCsv 的调用侧完成——进入 escapeCsvField 的都是文本值。 */
export type CsvQuoteMode = "all" | "necessary" | "never" | "strings";

export type CsvExportMode = CsvQuoteMode | "allExcel" | "necessaryExcel";

export function csvExportMode(settings: { csvQuoteMode: CsvQuoteMode; csvLongIntegerAsText?: boolean }): CsvExportMode {
  if (!settings.csvLongIntegerAsText) return settings.csvQuoteMode;
  return settings.csvQuoteMode === "necessary" ? "necessaryExcel" : "allExcel";
}

export const DEFAULT_CSV_QUOTE_MODE: CsvQuoteMode = "all";

/** 任意 wire 模式归一到可持久化的基础模式；Excel 变体回落到对应基础模式
 *  （设置里只存基础模式 + csvLongIntegerAsText 开关，变体按需推导）。 */
export function normalizeCsvQuoteMode(value: unknown): CsvQuoteMode {
  if (value === "allExcel") return "all";
  if (value === "necessaryExcel") return "necessary";
  return value === "necessary" || value === "never" || value === "strings" ? value : DEFAULT_CSV_QUOTE_MODE;
}

/** 导出对话框一次选定的 CSV 文本格式（分隔符/引号字符/引号模式/表头开关）。
 *  `quoteMode` 允许上游 #17426 的 Excel 变体（`allExcel`/`necessaryExcel`），
 *  它们只在导出管线里被 formatCsv/Rust 侧解析为基础模式 + 整数文本公式。 */
export interface CsvTextFormatOptions {
  quoteMode: CsvExportMode;
  /** 单字符分隔符；发送到后端时按字符串原样传，Rust 取首字符。 */
  delimiter: string;
  /** 单字符引号字符。 */
  quoteChar: string;
  includeHeader: boolean;
}

export const DEFAULT_CSV_DELIMITER = ",";
export const DEFAULT_CSV_QUOTE_CHAR = '"';

export function csvFieldNeedsQuotes(value: string, delimiter = DEFAULT_CSV_DELIMITER, quoteChar = DEFAULT_CSV_QUOTE_CHAR): boolean {
  return value.includes(quoteChar) || value.includes(delimiter) || value.includes("\r") || value.includes("\n");
}

export function escapeCsvField(value: string, quoteMode: CsvQuoteMode, delimiter = DEFAULT_CSV_DELIMITER, quoteChar = DEFAULT_CSV_QUOTE_CHAR): string {
  if (quoteMode === "never") return value;
  // strings 与 all 同路径：本函数只接收文本值（表头/字符串单元格），数值/布尔的
  // 裸写分流在 formatCsv 里做，与 Rust push_csv_value_formatted 的类型分发对齐。
  if (quoteMode === "necessary" && !csvFieldNeedsQuotes(value, delimiter, quoteChar)) return value;
  return `${quoteChar}${value.split(quoteChar).join(quoteChar + quoteChar)}${quoteChar}`;
}

/** 制表符分隔的导出按惯例落成 .tsv，其余仍是 .csv。 */
export function csvFileExtension(delimiter: string): string {
  return delimiter === "\t" ? "tsv" : "csv";
}
