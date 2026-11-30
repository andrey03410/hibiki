import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { JobDto } from "@hibiki/contracts";
import JobsPage from "./JobsPage";
import { DataContext, EMPTY } from "./WorkspaceUi";

function render(job: Partial<JobDto> & Pick<JobDto, "kind" | "result">) {
  const library = { ...EMPTY, jobs: [{
    id: "sample", state: "done", progress: 1, completed: 1, total: 1, attempt: 1,
    createdAt: "2026-11-30T12:00:00Z", updatedAt: "2026-11-30T12:00:00Z",
    ...job,
  } as JobDto] };
  return renderToStaticMarkup(createElement(DataContext.Provider, {
    value: {
      library,
      overview: { ...library, playlists: [], total: 0, tagCounts: {}, revision: "" },
      refresh: async () => {},
      notify: () => {},
      openImport: () => {},
    },
  }, createElement(JobsPage)));
}

const share = {
  kind: "share", share: { title: "Зимние OST", sharedBy: "andrey" },
  counts: { items: 2, tags: 0, playlists: 1, files: 2 },
};

it("shows a preview during upload and offers an optional playlist only when apply is allowed", () => {
  const uploading = render({ kind: "import", state: "queued", result: { uploading: true, preview: { ...share, canApply: false } } });
  expect(uploading).toContain("Зимние OST");
  expect(uploading).toContain("Загружаем архив");
  expect(uploading).not.toContain("Применить импорт");
  const ready = render({ kind: "import", result: { preview: { ...share, canApply: true } } });
  expect(ready).toMatch(/type="checkbox"[^>]*checked/);
  expect(ready).toContain("Создать плейлист");
  expect(ready).toContain("Применить импорт");
});

it("does not offer a download for a superseded export", () => {
  const html = render({ kind: "export", result: { replacedBy: "new", fileName: "hibiki-full.zip" } });
  expect(html).not.toContain("/api/jobs/sample/download");
  expect(html).toContain("#job-new");
});
