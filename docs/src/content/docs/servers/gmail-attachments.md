---
title: Gmail attachments
description: How a caller attaches a file on its own disk to a Gmail draft, what strad holds while it does, and what happens when an upload is lost.
---

`upsert_draft_email` and `send_email` take `attachments`: up to 10 files, 17 MB
in total. Each one is given in exactly one of three ways.

| Give            | When                                                                       |
| --------------- | -------------------------------------------------------------------------- |
| `upload_id`     | The file is on the caller's disk. Upload it first, with `create_upload_url` |
| `url`           | The file is already at an HTTPS link the server can fetch                  |
| `content_base64` | The file is tiny. Core's 4 MB request limit stops this at about 3 MB       |

## Attaching a local file

```
create_upload_url({ filename: "q3-report.pdf" })
```

```
Upload for "q3-report.pdf" (application/pdf)

**Upload ID:** upl_9f2kQ0x7bT1mZs4c

curl -sS --fail-with-body -X POST -g --upload-file '<path-to-file>' 'https://strad.example.com/mcp-upload/gmail-rw/…'
```

Run the `curl` with the path filled in between its quotes. `-g` stops curl reading
`[` or `{` in a filename as a pattern. It needs no header and no key, and the
bytes never pass through the conversation. It answers with what arrived:

```json
{
  "upload_id": "upl_9f2kQ0x7bT1mZs4c",
  "filename": "q3-report.pdf",
  "bytes": 3670016,
  "sha256": "9f86d081…",
  "attach_before": "2026-12-22T15:15:00.000Z"
}
```

Then draft with it:

```
upsert_draft_email({ …, attachments: [{ upload_id: "upl_9f2kQ0x7bT1mZs4c" }] })
```

Two files are two uploads. `filename` and `mime_type` on the attachment override
the ones the upload was made with.

## What strad holds, and for how long

The file waits in the bundle's memory. It is never written to a disk or a bucket.

- **The link** works for 15 minutes and takes one file. An upload that fails
  part-way hands the link back, so the same command can be run again.
- **The file** is held for 15 minutes after it arrives. It is let go of when
  Gmail has the draft or the message. If Gmail refuses, or a human declines the
  send, it stays, and the same `upload_id` can be retried.
- **One file** is at most 17 MB, which is what one message carries. A bigger one
  is refused from its declared length, before a byte is kept.
- **All mailboxes together** hold at most 64 MB, counted from the moment an
  upload is accepted. Past that an upload is a `503`, and the same command works
  once something is attached or expires. At most 500 links and files are
  outstanding at once.

## Who can use an upload

An upload belongs to the gateway slug its link was made through, and to that
slug's mailbox. The link is refused on any other slug's route, and the
`upload_id` is unknown to any other slug's tools, including another tier of the
same account: a file uploaded through `gmail-rw` cannot be attached through
`gmail-rw-external`.

`gmail-ro`, `gmail-rw` and `gmail-rw-external` can all be one mount at
`path: /gmail`, so the bundle cannot tell them apart by path. Core names the slug
in an `x-strad-slug` header on every request it makes to a supplementary image.
It is core's word: a client's header of that name goes nowhere, and a configured
one is replaced.

The URL is a credential. It carries a random 256-bit token and nothing about the
file. It can deliver that one file and do nothing else, and the token is not the
`upload_id`, so a URL in an edge access log does not name anything a tool will
attach. Neither the token nor the file's contents are logged by strad.

## When an upload is lost

A restart or a deploy empties the store. So does a second instance of the
bundle, from the caller's side: the upload can land on one instance and the draft
on the other. Either way the tool answers with an error that says to upload the
file again. It never writes a draft without the attachment.

| The caller sees                                 | It means                                                 | Do                             |
| ----------------------------------------------- | -------------------------------------------------------- | ------------------------------ |
| `curl`: 400                                     | An empty file, or the transfer broke off                 | Check the path, run it again   |
| `curl`: 409                                     | The link already has its file                            | Attach it, or get a new link   |
| `curl`: 410                                     | Expired, already attached, lost to a restart, wrong slug | Call `create_upload_url` again |
| `curl`: 413                                     | Over 17 MB                                               | Send a link to the file        |
| `curl`: 503                                     | 64 MB is already waiting                                 | Run it again in a few minutes  |
| Tool: `Upload "…" is not here`                  | The same as 410, after the upload                        | Upload again                   |
| Tool: `this server cannot take uploads`         | No strad gateway with a `publicUrl` in front             | Use `url` or `content_base64`  |

## Which slugs have it

`create_upload_url` is a `readwrite` tool. A slug with a `tools: allow:` list has
to name it, beside `upsert_draft_email`. It sends nothing and touches no mailbox,
so it gives a `-rw` slug no way to send, and [the human in front of
`send_email`](/servers/confirmations/) sees an uploaded file's name, type and
size in the prompt like any other attachment.
