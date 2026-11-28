// The document writes of the owner accept that decision-study-board.test.ts (c) pins: every commit that writes at least
// one document, in commit order, with the stage call id and action ids normalized, and the uploads it makes.
// Recorded from origin/main at ab095ed8b (the test passes there with the digest it replaced) and reproduced on the
// head. Read-only transactions are intentionally not pinned: the claim gate (#281) adds some before the act-journal
// write, and they carry no document.

export const ACCEPT_WRITING_COMMITS: string[][] = [
  [
    "create hostedAccounts/ZjMtYWNjb3VudA/productions/ZjMtcHJvZHVjZQ/stageCalls/shot-plan/records/call_<id>",
    "create hostedAccounts/ZjMtYWNjb3VudA/productions/ZjMtcHJvZHVjZQ/callBudgets/stage_call-call_<id>",
    "set hostedAccounts/ZjMtYWNjb3VudA/productions/ZjMtcHJvZHVjZQ/stageCalls/shot-plan",
    "set studioOpenWork/index",
    "set studioOpenWork/index/entries/df86c3017c56193573adf2344abeb41408cb09a0aef7d488fefc7fe18a9e10a8",
    "set studioOpenWork/index/revisions/df86c3017c56193573adf2344abeb41408cb09a0aef7d488fefc7fe18a9e10a8",
    "create hostedAccounts/ZjMtYWNjb3VudA/productions/ZjMtcHJvZHVjZQ/studioWork/acts",
    "create hostedAccounts/ZjMtYWNjb3VudA/productions/ZjMtcHJvZHVjZQ/studyRequests/storyboard",
  ],
  [
    "create hostedAccounts/ZjMtYWNjb3VudA/productions/ZjMtcHJvZHVjZQ/stateValues/studio-document-f7c921c78ee51d0743ebbf34173044b30b680955777798d43f1306bfcc8bece6/pages/000000000000",
  ],
  [
    "create hostedAccounts/ZjMtYWNjb3VudA/productions/ZjMtcHJvZHVjZQ/stateValues/studio-document-f7c921c78ee51d0743ebbf34173044b30b680955777798d43f1306bfcc8bece6",
  ],
  [
    "create hostedAccounts/ZjMtYWNjb3VudA/productions/ZjMtcHJvZHVjZQ/artifacts/cHJvZHVjdGlvbi1wbGFu/revisions/00000000000000000001",
    "create hostedAccounts/ZjMtYWNjb3VudA/productions/ZjMtcHJvZHVjZQ/artifacts/cHJvZHVjdGlvbi1wbGFu",
    "create hostedAccounts/ZjMtYWNjb3VudA/productions/ZjMtcHJvZHVjZQ/artifactIndex/production-plan",
  ],
  [
    "create hostedAccounts/ZjMtYWNjb3VudA/productions/ZjMtcHJvZHVjZQ/stateValues/studio-run-688c96aa5c25c39a9a35b6a6679198ab7523ef50cb3ad403d8fe9f6a5ced1cc6/pages/000000000000",
  ],
  [
    "create hostedAccounts/ZjMtYWNjb3VudA/productions/ZjMtcHJvZHVjZQ/stateValues/studio-run-688c96aa5c25c39a9a35b6a6679198ab7523ef50cb3ad403d8fe9f6a5ced1cc6",
  ],
  [
    "set hostedAccounts/ZjMtYWNjb3VudA/productions/ZjMtcHJvZHVjZQ",
    "create hostedAccounts/ZjMtYWNjb3VudA/productions/ZjMtcHJvZHVjZQ/history/00000000000000000001",
    "create hostedAccounts/ZjMtYWNjb3VudA/productions/ZjMtcHJvZHVjZQ/historyEventIds/dfd92f5d7c544a43fd817ed2c58078b419617fcbd2d5bcc432f07102dc6c5a13",
    "create hostedAccounts/ZjMtYWNjb3VudA/productions/ZjMtcHJvZHVjZQ/controller/current",
  ],
  [
    "set hostedAccounts/ZjMtYWNjb3VudA/productions/ZjMtcHJvZHVjZQ",
    "create hostedAccounts/ZjMtYWNjb3VudA/actions/<id>",
  ],
  [
    "create hostedAccounts/ZjMtYWNjb3VudA/productions/ZjMtcHJvZHVjZQ/artifacts/Ym9hcmQ/revisions/00000000000000000001/boardIndex/current",
    "create hostedAccounts/ZjMtYWNjb3VudA/productions/ZjMtcHJvZHVjZQ/artifacts/Ym9hcmQ/revisions/00000000000000000001",
    "create hostedAccounts/ZjMtYWNjb3VudA/productions/ZjMtcHJvZHVjZQ/artifacts/Ym9hcmQ",
    "create hostedAccounts/ZjMtYWNjb3VudA/productions/ZjMtcHJvZHVjZQ/artifactIndex/board",
  ],
  [
    "set studioOpenWork/index",
    "set studioOpenWork/index/entries/df86c3017c56193573adf2344abeb41408cb09a0aef7d488fefc7fe18a9e10a8",
    "set studioOpenWork/index/revisions/df86c3017c56193573adf2344abeb41408cb09a0aef7d488fefc7fe18a9e10a8",
    "set hostedAccounts/ZjMtYWNjb3VudA/productions/ZjMtcHJvZHVjZQ/studyRequests/storyboard",
    "set hostedAccounts/ZjMtYWNjb3VudA/productions/ZjMtcHJvZHVjZQ",
    "create hostedAccounts/ZjMtYWNjb3VudA/actions/<id>",
  ],
  [
    "set studioOpenWork/index",
    "set studioOpenWork/index/entries/df86c3017c56193573adf2344abeb41408cb09a0aef7d488fefc7fe18a9e10a8",
    "set studioOpenWork/index/revisions/df86c3017c56193573adf2344abeb41408cb09a0aef7d488fefc7fe18a9e10a8",
    "set hostedAccounts/ZjMtYWNjb3VudA/productions/ZjMtcHJvZHVjZQ/agentWorkIndex/current",
    "set hostedAccounts/ZjMtYWNjb3VudA/agentWorkOpen/current",
    "set hostedAccounts/ZjMtYWNjb3VudA/productions/ZjMtcHJvZHVjZQ/agentWork/d29ya182YzQxY2UxNWMwNmI1MjczNjI4YjBlYjE2OGE3OTU1ODNlYjVkYTIyODNlNGRmNzZhN2ZmNzM3ZGVhZGMzMjFl",
    "set hostedAccounts/ZjMtYWNjb3VudA/productions/ZjMtcHJvZHVjZQ/agentWork/d29ya180MjIyZjc1OGEzOTQ1MGMyMzk0MDQzNDg1OTJkMmQ5MmUxMGNkMGI0ODk0MzMwN2FiYzY3NjNjY2NkZGMwZjBk",
    "set hostedAccounts/ZjMtYWNjb3VudA/productions/ZjMtcHJvZHVjZQ/agentWork/d29ya181MTMwOTJhY2JlZjgxMWFmMDJkZGVjNWM1M2Y4NDNiOTViNmZkYmM3YWYyZTE0ODljMDQ3NmJhMzdiY2JiYTgw",
    "set hostedAccounts/ZjMtYWNjb3VudA/productions/ZjMtcHJvZHVjZQ/agentWork/d29ya18yNjgwMzFjYWFiNjg1ZDc1NDU5OTMyYjlhNzNlYzc1YWU0MDEyNGNkMmMyYzE5NmYyZGEyMTFmZDU0MmRkNTU2",
    "set hostedAccounts/ZjMtYWNjb3VudA/productions/ZjMtcHJvZHVjZQ/agentWork/d29ya181YmNlZmY0MWEyYmY3ODM1NDdkMTQzNWNjYzNmMWVhYmQwNmY4YjU5MTQyYjczNjEyNjkyYzBjYTBmZmMwODNj",
    "set hostedAccounts/ZjMtYWNjb3VudA/productions/ZjMtcHJvZHVjZQ/agentWork/d29ya19lOTM5MmU0NGU0OWI1NGExMjI0NDg5ODIxODhjMTk5YWVkNjc0YmFkZjM2MDA0NzM5MTdlZGJjMzhiZjdlNjRi",
  ],
  [
    "set hostedAccounts/ZjMtYWNjb3VudA/productions/ZjMtcHJvZHVjZQ/studioWork/acts",
  ],
];

export const ACCEPT_UPLOADS: string[] = ["decision-study-board/store-v2/sha256/2e/2eed64b2924e2877650df6b7e022eccf358bbe79da695d0d8f3316fd001ba7ce.meta.json"];
