---
name: remarkable
description: Browse reMarkable notebooks, queue OCR transcription ingest batches, and search previously transcribed notes.
tools: [remarkable_list, remarkable_ingest, search_artifacts, read_archive]
---
# reMarkable Notes

Browse notebooks on the connected reMarkable tablet, queue deterministic OCR transcription, and search already-ingested transcripts.

## Workflow
1. Call `remarkable_list` to view notebooks/folders and each document's ingest state (`new`, `changed`, `ingesting`, `current`, `failed`).
2. Call `remarkable_ingest` (requires person approval) with the chosen document ids to queue deterministic transcription batches when the user asks to ingest or retry notebooks.
3. To answer questions from past handwritten notes, search `search_artifacts` (`artifact_kind: "remarkable.transcript"`) and read full passages with `read_archive`.
