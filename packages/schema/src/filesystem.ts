export * as FileSystem from "./filesystem"

import { Schema } from "effect"
import { optional } from "./schema"
import { define, inventory } from "./event"
import { NonNegativeInt, PositiveInt, RelativePath } from "./schema"

const Edited = define({
  type: "file.edited",
  schema: { file: Schema.String },
})
export const Event = { Edited, Definitions: inventory(Edited) }

export interface Entry extends Schema.Schema.Type<typeof Entry> {}
export const Entry = Schema.Struct({
  path: RelativePath,
  type: Schema.Literals(["file", "directory"]),
  // Bytes on disk. Files: stat size. Directories: recursive sum of known
  // descendant file sizes when the subtree is indexed. Omitted until captured.
  size: Schema.Number.pipe(optional),
  // Epoch-ms mtime. Files only. Paired with size for mention/explorer meta.
  mtime: Schema.Number.pipe(optional),
  // Number of logical text lines when the file is small and decodable enough
  // to inspect during indexing. Binary and oversized files omit this field.
  lineCount: Schema.Number.pipe(optional),
}).annotate({ identifier: "FileSystem.Entry" })

export interface Submatch extends Schema.Schema.Type<typeof Submatch> {}
export const Submatch = Schema.Struct({
  text: Schema.String,
  start: NonNegativeInt,
  end: NonNegativeInt,
}).annotate({ identifier: "FileSystem.Submatch" })

export interface Match extends Schema.Schema.Type<typeof Match> {}
export const Match = Schema.Struct({
  entry: Entry,
  line: PositiveInt,
  offset: NonNegativeInt,
  text: Schema.String,
  // One-based UTF-16 source column, not a ripgrep byte offset.
  previewColumn: PositiveInt.pipe(optional),
  previewTruncated: Schema.Boolean.pipe(optional),
  submatches: Schema.Array(Submatch),
}).annotate({ identifier: "FileSystem.Match" })

export class FindInput extends Schema.Class<FindInput>("FileSystem.FindInput")({
  query: Schema.String,
  type: Schema.Literals(["file", "directory"]).pipe(optional),
  limit: PositiveInt.pipe(optional),
}) {}
