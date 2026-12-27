import type { MessageInput, ParseMode } from "./types";

export const CHUNK_LIMIT = 4000;
export const MAX_CHUNKS = 3;
export const TRUNCATION_NOTICE = "\n\n…（内容过长，已截断）";

interface TextSegment {
  text: string;
  bold: boolean;
}

interface StyleCell {
  character: string;
  bold: boolean;
}

export interface PlannedMessage {
  /** Text containing formatting syntax for Telegram. */
  formatted: string;
  /** Equivalent unformatted text used for the parse-mode fallback retry. */
  plain: string;
  parseMode?: ParseMode;
}

export interface MessagePlan {
  messages: PlannedMessage[];
  truncated: boolean;
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeMarkdownV2(value: string): string {
  return value.replace(/([\\_*\[\]()~`>#+\-=|{}.!])/g, "\\$1");
}

function escapeMarkdown(value: string): string {
  // Legacy Markdown accepts backslash escapes for its formatting characters.
  return value.replace(/([\\_*`\[\]])/g, "\\$1");
}

function exceedsCodePointLimit(
  segments: TextSegment[],
  limit: number,
): boolean {
  let count = 0;
  for (const segment of segments) {
    for (const _character of segment.text) {
      count += 1;
      if (count > limit) {
        return true;
      }
    }
  }
  return false;
}

function takePrefix(segments: TextSegment[], limit: number): TextSegment[] {
  const result: TextSegment[] = [];
  let remaining = limit;

  for (const segment of segments) {
    if (remaining === 0) {
      break;
    }

    let consumed = "";
    let count = 0;
    for (const character of segment.text) {
      if (count === remaining) {
        break;
      }
      consumed += character;
      count += 1;
    }

    if (consumed.length > 0) {
      result.push({ text: consumed, bold: segment.bold });
    }
    remaining -= count;
  }

  return result;
}

function renderPiece(
  piece: TextSegment,
  parseMode: ParseMode | undefined,
  escapePlainForHtml: boolean,
): string {
  if (parseMode === "HTML") {
    if (piece.bold) {
      return `<b>${escapeHtml(piece.text)}</b>`;
    }
    return escapePlainForHtml ? escapeHtml(piece.text) : piece.text;
  }

  if (parseMode === "MarkdownV2") {
    return piece.bold ? `*${escapeMarkdownV2(piece.text)}*` : piece.text;
  }

  if (parseMode === "Markdown") {
    return piece.bold ? `*${escapeMarkdown(piece.text)}*` : piece.text;
  }

  return piece.text;
}

function groupCells(cells: StyleCell[]): TextSegment[] {
  const pieces: TextSegment[] = [];
  for (const cell of cells) {
    const previous = pieces.at(-1);
    if (previous && previous.bold === cell.bold) {
      previous.text += cell.character;
    } else {
      pieces.push({ text: cell.character, bold: cell.bold });
    }
  }
  return pieces;
}

export function prepareMessages(input: MessageInput): MessagePlan {
  const hasTitle = input.title !== undefined && input.title.length > 0;
  const segments: TextSegment[] = [];

  if (hasTitle) {
    segments.push({ text: input.title as string, bold: true });
    segments.push({ text: "\n\n", bold: false });
  }
  segments.push({ text: input.text, bold: false });

  const maxTotalCharacters = CHUNK_LIMIT * MAX_CHUNKS;
  const truncated = exceedsCodePointLimit(segments, maxTotalCharacters);
  const retainedLimit = truncated
    ? maxTotalCharacters - [...TRUNCATION_NOTICE].length
    : maxTotalCharacters;
  const retained = takePrefix(segments, retainedLimit);

  if (truncated) {
    retained.push({ text: TRUNCATION_NOTICE, bold: false });
  }

  const cells: StyleCell[] = [];
  for (const segment of retained) {
    for (const character of segment.text) {
      cells.push({ character, bold: segment.bold });
    }
  }

  // A title asks for bold display. Without an explicit parse mode, HTML is the
  // safest internal mode: the title is wrapped and the body is escaped so it
  // remains literal text.
  const parseMode: ParseMode | undefined =
    input.parse_mode ?? (hasTitle ? "HTML" : undefined);
  const escapePlainForHtml = parseMode === "HTML" && input.parse_mode === undefined;
  const messages: PlannedMessage[] = [];

  for (let offset = 0; offset < cells.length; offset += CHUNK_LIMIT) {
    const pieces = groupCells(cells.slice(offset, offset + CHUNK_LIMIT));
    const plain = pieces.map((piece) => piece.text).join("");
    const formatted = pieces
      .map((piece) => renderPiece(piece, parseMode, escapePlainForHtml))
      .join("");

    messages.push(
      parseMode === undefined
        ? { formatted, plain }
        : { formatted, plain, parseMode },
    );
  }

  return { messages, truncated };
}
