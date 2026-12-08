# PDF text can be missed without a meaningful skip reason

Status: DRAFT, 2026-11-21. Author: instinct.

## Situation
The benchmark used compressed and uncompressed PDFs with the same visible marker. Compressed text did not match and was not reported skipped; uncompressed PDF syntax matched as raw text. The current apps/api/lib/grep.ts still decodes bytes directly as UTF-8, with no document extractor. packages/shared/src/edit.ts uses a NUL-byte probe for binary detection, not document-type detection.

## Why it hurts
A scanned count can be read as evidence that the document text was searched. For compressed PDFs that is false. Raw PDF matches are not a substitute for visible-text search.

## What would help
Define grep as raw text and explicitly classify unsupported documents, or add document extraction as a separate mode with clear page/location output. Report unsupported PDF/document content as such, rather than implying visible text was searched. Do not promise OCR unless it exists.

## Acceptance tests
Compressed and uncompressed PDFs containing the same visible marker must either both return extracted text hits or both receive an explicit unsupported-document result. Include image-only, encrypted and malformed PDFs in skip/error tests.

## Evidence and scope
Rechecked against live CLI/API build `src-ebd5504cc480` and source `rift-code/instinct` at `f9bf222c7c7874225b6417c31398811546e925d63b465499dc11d465bd3906cd` unless a paragraph explicitly identifies the earlier benchmark. Raw timings: [2026-11-21 benchmark CSV](benchmarks/2026-11-21-src-ebd5504cc480.csv), 183 measurements. Proposed fixes and acceptance tests are drafts, not claims that they already work.
