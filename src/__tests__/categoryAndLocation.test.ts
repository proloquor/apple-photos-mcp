/**
 * Tests for the category / near-photos query filters, the list-labels
 * discovery tool, and collect-to-album's batching.
 *
 * These cover the TypeScript layer: that filters reach the sidecar as the
 * right CLI flags, that the resolution reports survive back out, and that
 * collect-to-album batches, dedupes, and reports partial writes correctly.
 * The Python-side matching and clustering maths are covered separately.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../utils/python.js", () => ({
  runPhotosReader: vi.fn(),
  checkDependencies: vi.fn(),
  sidecarBusy: vi.fn(() => false),
  isVenvReady: vi.fn(() => true),
}));

vi.mock("node:fs", () => ({
  statSync: vi.fn(),
  existsSync: vi.fn(),
  realpathSync: vi.fn(),
}));

import { statSync, existsSync, realpathSync } from "node:fs";
import { PhotosManager } from "../services/photosManager.js";
import { runPhotosReader, sidecarBusy, isVenvReady } from "../utils/python.js";

const runMock = vi.mocked(runPhotosReader);
const busyMock = vi.mocked(sidecarBusy);
const venvReadyMock = vi.mocked(isVenvReady);
const statMock = vi.mocked(statSync);
const existsMock = vi.mocked(existsSync);
const realpathMock = vi.mocked(realpathSync);

/** The args the sidecar was invoked with on call `n` (0-based). */
function argsOf(n = 0): string[] {
  return runMock.mock.calls[n]?.[1] as string[];
}

/** Wrap a payload the way runPhotosReader does: { data } | { error }. */
const reply = (data: unknown) => ({ data }) as never;

const EMPTY_QUERY = { count: 0, returned: 0, photos: [] };

describe("category / near-photos / list-labels / collect-to-album", () => {
  let manager: PhotosManager;

  beforeEach(() => {
    manager = new PhotosManager();
    runMock.mockReset();
    busyMock.mockReset();
    busyMock.mockReturnValue(false);
    venvReadyMock.mockReset();
    venvReadyMock.mockReturnValue(true);
    statMock.mockReset();
    // Throwing statSync disables the metadata cache, so every call in these
    // tests reaches the (mocked) sidecar and is observable.
    statMock.mockImplementation(() => {
      throw new Error("ENOENT: no such file");
    });
    existsMock.mockReset();
    existsMock.mockReturnValue(true);
    realpathMock.mockReset();
    realpathMock.mockImplementation(((p: unknown) => String(p)) as typeof realpathSync);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // -------------------------------------------------------------------
  describe("query: category filter", () => {
    it("passes each category as a repeated --category flag", async () => {
      runMock.mockResolvedValue(reply(EMPTY_QUERY));
      await manager.query({ category: ["food", "drinks"] });
      expect(argsOf()).toContain("--category=food");
      expect(argsOf()).toContain("--category=drinks");
    });

    it("composes with label rather than replacing it", async () => {
      runMock.mockResolvedValue(reply(EMPTY_QUERY));
      await manager.query({ category: ["food"], label: ["Dog"] });
      expect(argsOf()).toContain("--category=food");
      expect(argsOf()).toContain("--label=Dog");
    });

    it("sends no --category flag when the filter is absent", async () => {
      runMock.mockResolvedValue(reply(EMPTY_QUERY));
      await manager.query({ keyword: ["x"] });
      expect(argsOf().some((a) => a.startsWith("--category="))).toBe(false);
    });

    it("relays categoryResolution back to the caller", async () => {
      runMock.mockResolvedValue(
        reply({
          count: 3,
          returned: 3,
          photos: [],
          categoryResolution: {
            categories: [{ category: "food", curated: true, labels: ["Pizza"], labelCount: 1 }],
            resolvedLabels: ["Pizza"],
            unmatchedCategories: [],
            vocabularySize: 212,
          },
        })
      );
      const result = await manager.query({ category: ["food"] });
      expect(result.categoryResolution?.resolvedLabels).toEqual(["Pizza"]);
      expect(result.categoryResolution?.vocabularySize).toBe(212);
    });

    it("relays an unmatched category so an empty result is explainable", async () => {
      runMock.mockResolvedValue(
        reply({
          count: 0,
          returned: 0,
          photos: [],
          categoryResolution: {
            categories: [{ category: "zzz", curated: false, labels: [], labelCount: 0 }],
            resolvedLabels: [],
            unmatchedCategories: ["zzz"],
            vocabularySize: 212,
          },
        })
      );
      const result = await manager.query({ category: ["zzz"] });
      expect(result.count).toBe(0);
      expect(result.categoryResolution?.unmatchedCategories).toEqual(["zzz"]);
    });
  });

  // -------------------------------------------------------------------
  describe("query: nearPhotos filter", () => {
    const A = "33AC0410-D367-43AE-A839-12C7EF482020";
    const B = "1EB2B765-0765-43BA-A90C-0F0AE547B343";

    it("passes each source UUID as a repeated --near-photos flag", async () => {
      runMock.mockResolvedValue(reply(EMPTY_QUERY));
      await manager.query({ nearPhotos: [A, B] });
      expect(argsOf()).toContain(`--near-photos=${A}`);
      expect(argsOf()).toContain(`--near-photos=${B}`);
    });

    it("passes the radius when given alongside nearPhotos", async () => {
      runMock.mockResolvedValue(reply(EMPTY_QUERY));
      await manager.query({ nearPhotos: [A], nearPhotosRadiusKm: 0.5 });
      expect(argsOf()).toContain("--near-photos-radius=0.5");
    });

    it("omits the radius flag when only nearPhotos is given (sidecar default applies)", async () => {
      runMock.mockResolvedValue(reply(EMPTY_QUERY));
      await manager.query({ nearPhotos: [A] });
      expect(argsOf().some((a) => a.startsWith("--near-photos-radius="))).toBe(false);
    });

    it("rejects a radius with no nearPhotos instead of silently ignoring it", async () => {
      // Accepting this would let a caller believe a radius is in effect when
      // nothing location-related is being filtered at all.
      await expect(manager.query({ nearPhotosRadiusKm: 2 })).rejects.toThrow(
        /nearPhotosRadiusKm requires nearPhotos/
      );
      expect(runMock).not.toHaveBeenCalled();
    });

    it("composes with the coordinate-based near filter", async () => {
      runMock.mockResolvedValue(reply(EMPTY_QUERY));
      await manager.query({ nearPhotos: [A], near: "41.89,-87.62,1" });
      expect(argsOf()).toContain(`--near-photos=${A}`);
      expect(argsOf()).toContain("--near=41.89,-87.62,1");
    });

    it("composes with unrelated filters (dates, category) in one call", async () => {
      runMock.mockResolvedValue(reply(EMPTY_QUERY));
      await manager.query({
        nearPhotos: [A],
        category: ["food"],
        fromDate: "2026-07-01",
        limit: 50,
      });
      const args = argsOf();
      expect(args).toContain(`--near-photos=${A}`);
      expect(args).toContain("--category=food");
      expect(args).toContain("--from-date=2026-07-01");
      expect(args).toContain("--limit=50");
    });

    it("relays the nearPhotos cluster report", async () => {
      runMock.mockResolvedValue(
        reply({
          count: 7,
          returned: 7,
          photos: [],
          nearPhotos: {
            requested: 2,
            resolved: 2,
            withLocation: 1,
            notFound: [],
            withoutLocation: [B],
            radiusKm: 0.15,
            clusters: [{ latitude: 41.8925, longitude: -87.6244, sourceCount: 1, spreadKm: 0 }],
          },
        })
      );
      const result = await manager.query({ nearPhotos: [A, B] });
      expect(result.nearPhotos?.clusters).toHaveLength(1);
      expect(result.nearPhotos?.withoutLocation).toEqual([B]);
    });
  });

  // -------------------------------------------------------------------
  describe("listLabels", () => {
    it("requests the whole vocabulary with no filter flags", async () => {
      runMock.mockResolvedValue(reply({ count: 0, returned: 0, labels: [] }));
      await manager.listLabels();
      const args = argsOf();
      expect(args.some((a) => a.startsWith("--limit="))).toBe(false);
      expect(args.some((a) => a.startsWith("--contains="))).toBe(false);
      expect(args.some((a) => a.startsWith("--category="))).toBe(false);
    });

    it("passes limit, contains and repeated category flags", async () => {
      runMock.mockResolvedValue(reply({ count: 0, returned: 0, labels: [] }));
      await manager.listLabels({ limit: 25, contains: "piz", category: ["food", "drinks"] });
      const args = argsOf();
      expect(args).toContain("--limit=25");
      expect(args).toContain("--contains=piz");
      expect(args).toContain("--category=food");
      expect(args).toContain("--category=drinks");
    });

    it("relays labels and knownCategories", async () => {
      runMock.mockResolvedValue(
        reply({
          count: 2,
          returned: 2,
          labels: [
            { label: "Food", count: 120 },
            { label: "Pizza", count: 40 },
          ],
          knownCategories: ["food", "pets"],
        })
      );
      const result = await manager.listLabels();
      expect(result.labels[0]).toEqual({ label: "Food", count: 120 });
      expect(result.knownCategories).toEqual(["food", "pets"]);
    });

    it("is cached against the library mtime like the other catalog commands", async () => {
      // A readable DB file re-enables the cache that beforeEach disables.
      statMock.mockImplementation(() => ({ mtimeMs: 42 }) as ReturnType<typeof statSync>);
      runMock.mockResolvedValue(
        reply({ count: 1, returned: 1, labels: [{ label: "Food", count: 1 }] })
      );
      await manager.listLabels();
      await manager.listLabels();
      expect(runMock).toHaveBeenCalledTimes(1);
    });

    it("caches each filter combination separately (the key folds in args)", async () => {
      statMock.mockImplementation(() => ({ mtimeMs: 42 }) as ReturnType<typeof statSync>);
      runMock.mockResolvedValue(reply({ count: 0, returned: 0, labels: [] }));
      await manager.listLabels();
      await manager.listLabels({ contains: "piz" });
      expect(runMock).toHaveBeenCalledTimes(2);
    });
  });

  // -------------------------------------------------------------------
  describe("collectToAlbum", () => {
    const savedGate = process.env.APPLE_PHOTOS_MCP_ENABLE_WRITES;

    beforeEach(() => {
      process.env.APPLE_PHOTOS_MCP_ENABLE_WRITES = "1";
    });

    afterEach(() => {
      if (savedGate === undefined) delete process.env.APPLE_PHOTOS_MCP_ENABLE_WRITES;
      else process.env.APPLE_PHOTOS_MCP_ENABLE_WRITES = savedGate;
    });

    const albumRef = { uuid: "ALB-1", name: "Chicago Food", path: "Chicago Food" };
    /** A UUID-shaped id derived from an index. */
    const uid = (i: number) => `00000000-0000-0000-0000-${String(i).padStart(12, "0")}`;

    /** create-album, then one add-to-album per batch. */
    function mockAlbumFlow(created: boolean, batchSizes: number[]) {
      runMock.mockImplementation((async (command: string, args: string[]) => {
        if (command === "create-album") return reply({ album: albumRef, created });
        if (command === "add-to-album") {
          const uuids = args
            .filter((a) => a.startsWith("--uuid="))
            .map((a) => a.slice("--uuid=".length));
          batchSizes.push(uuids.length);
          return reply({
            album: albumRef,
            addedCount: uuids.length,
            added: uuids,
            alreadyPresent: [],
            notFound: [],
          });
        }
        throw new Error(`unexpected command ${command}`);
      }) as unknown as typeof runPhotosReader);
    }

    it("is gated behind the write flag", async () => {
      delete process.env.APPLE_PHOTOS_MCP_ENABLE_WRITES;
      await expect(manager.collectToAlbum("X", [uid(1)])).rejects.toThrow(
        /APPLE_PHOTOS_MCP_ENABLE_WRITES=1/
      );
      expect(runMock).not.toHaveBeenCalled();
    });

    it("rejects an empty UUID list", async () => {
      await expect(manager.collectToAlbum("X", [])).rejects.toThrow(/At least one UUID/);
      expect(runMock).not.toHaveBeenCalled();
    });

    it("creates the album then adds in a single batch for a small set", async () => {
      const batches: number[] = [];
      mockAlbumFlow(true, batches);
      const result = await manager.collectToAlbum("Chicago Food", [uid(1), uid(2)]);
      expect(runMock.mock.calls[0][0]).toBe("create-album");
      expect(batches).toEqual([2]);
      expect(result.albumCreated).toBe(true);
      expect(result.addedCount).toBe(2);
      expect(result.batches).toBe(1);
    });

    it("splits a large set into 100-photo batches", async () => {
      const batches: number[] = [];
      mockAlbumFlow(false, batches);
      const uuids = Array.from({ length: 250 }, (_, i) => uid(i));
      const result = await manager.collectToAlbum("Chicago Food", uuids);
      expect(batches).toEqual([100, 100, 50]);
      expect(result.batches).toBe(3);
      expect(result.addedCount).toBe(250);
      expect(result.albumCreated).toBe(false);
    });

    it("dedupes before batching so a repeat never inflates the work", async () => {
      const batches: number[] = [];
      mockAlbumFlow(true, batches);
      const result = await manager.collectToAlbum("X", [uid(1), uid(1), uid(2)]);
      expect(result.requestedCount).toBe(2);
      expect(batches).toEqual([2]);
    });

    it("targets the album by UUID once created, not by name", async () => {
      // A name lookup would be ambiguous when a same-named album exists in
      // another folder; the create response gives an unambiguous id.
      const batches: number[] = [];
      mockAlbumFlow(true, batches);
      await manager.collectToAlbum("Chicago Food", [uid(1)]);
      const addArgs = runMock.mock.calls[1][1] as string[];
      expect(addArgs).toContain(`--album=${albumRef.uuid}`);
    });

    it("passes the folder through to create-album", async () => {
      const batches: number[] = [];
      mockAlbumFlow(true, batches);
      await manager.collectToAlbum("Chicago Food", [uid(1)], { folder: "Trips/2026" });
      expect(runMock.mock.calls[0][1]).toContain("--folder=Trips/2026");
    });

    it("skips create-album entirely when createIfMissing is false", async () => {
      const batches: number[] = [];
      mockAlbumFlow(true, batches);
      await manager.collectToAlbum("Chicago Food", [uid(1)], { createIfMissing: false });
      expect(runMock.mock.calls[0][0]).toBe("add-to-album");
      expect(runMock.mock.calls[0][1]).toContain("--album=Chicago Food");
    });

    it("aggregates alreadyPresent and notFound across batches", async () => {
      let call = 0;
      runMock.mockImplementation((async (command: string) => {
        if (command === "create-album") return reply({ album: albumRef, created: false });
        call++;
        return reply({
          album: albumRef,
          addedCount: 1,
          added: [`added-${call}`],
          alreadyPresent: [`present-${call}`],
          notFound: [`missing-${call}`],
        });
      }) as unknown as typeof runPhotosReader);
      const uuids = Array.from({ length: 150 }, (_, i) => uid(i));
      const result = await manager.collectToAlbum("X", uuids);
      expect(result.batches).toBe(2);
      expect(result.added).toEqual(["added-1", "added-2"]);
      expect(result.alreadyPresent).toEqual(["present-1", "present-2"]);
      expect(result.notFound).toEqual(["missing-1", "missing-2"]);
    });

    it("reports how much was already written when a later batch fails", async () => {
      // The album is left partially filled — the error has to say so, or the
      // caller can't tell a total failure from a partial one.
      let adds = 0;
      runMock.mockImplementation((async (command: string, args: string[]) => {
        if (command === "create-album") return reply({ album: albumRef, created: true });
        adds++;
        if (adds === 2) throw new Error("AppleScript timed out");
        const uuids = args.filter((a) => a.startsWith("--uuid="));
        return reply({
          album: albumRef,
          addedCount: uuids.length,
          added: uuids.map((a) => a.slice("--uuid=".length)),
          alreadyPresent: [],
          notFound: [],
        });
      }) as unknown as typeof runPhotosReader);

      const uuids = Array.from({ length: 150 }, (_, i) => uid(i));
      await expect(manager.collectToAlbum("Chicago Food", uuids)).rejects.toThrow(
        /batch 2 of 2.*100 photo\(s\) already added.*idempotent.*AppleScript timed out/s
      );
    });
  });
});
