"""v2.2.1 可靠性回归。无需联网、模型或持久的 runs 目录。"""
import io
import json
import os
import sqlite3
import sys
import tempfile
import unittest
from contextlib import closing, redirect_stdout, redirect_stderr
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
import common
import download
import frames
import make_frames_pdf
import prepare_cache
import review
import transcribe
import webui
import webui_jobs


class ReliabilityTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)

    def test_dense_auto(self):
        for duration, n in [(10, 19), (10.5, 21), (50.5, 101), (300, 300)] + [
                (49.5, i) for i in (95, 97, 98, 99)]:
            for scenes in ([], [0.8, 2, 4.49, 7.0, 8.28]):
                with self.subTest(duration=duration, n=n, scenes=scenes):
                    ts = [t for t, source in frames.plan_points("auto", scenes, 0, duration, n)]
                    self.assertEqual(len(ts), n)
                    self.assertTrue(0 <= ts[0] < ts[-1] < duration)
                    self.assertTrue(all(b - a >= .5 - 1e-6 for a, b in zip(ts, ts[1:])))

    def test_index_commit_failure_keeps_previous_frames(self):
        video = self.root / "a.mp4"
        video.touch()
        folder = self.root / "frames"
        folder.mkdir()
        old = frames.make_name(1, 1.0)
        (folder / old).write_bytes(b"old")
        index = folder / "frames.json"
        index.write_text(json.dumps([{"file": old, "t": 1, "source": "uniform"}]), encoding="utf8")
        before = {f.name: f.read_bytes() for f in folder.iterdir()}

        def decode(ff, video, batch):
            batch[0]["path"].write_bytes(b"new")
            return [(True, "", 1.0)]

        with mock.patch.object(sys, "argv", ["frames", "--video", str(video), "--out-dir",
                                            str(self.root), "--budget", "1", "--mode", "uniform"]), \
                mock.patch.object(frames, "probe_duration", return_value=2), \
                mock.patch.object(frames, "find_tool", return_value="tool"), \
                mock.patch.object(frames, "extract_batch", side_effect=decode), \
                mock.patch.object(frames, "write_json_atomic", side_effect=OSError("full")) as commit, \
                redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            frames.main()
        commit.assert_called_once()
        self.assertEqual(before, {f.name: f.read_bytes() for f in folder.iterdir()})

    def test_separate_episode_roots(self):
        files = []
        for name in ("A", "B"):
            path = self.root / name
            path.mkdir()
            (path / "videoInfo.json").touch()
            files.append(path / "video.m4s")
        with redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            prepare_cache.single_episode_root(self.root, files)

    def test_one_episode_with_quality_choices(self):
        path = self.root / "A"
        path.mkdir()
        (path / "videoInfo.json").touch()
        files = [path / n for n in ("audio/a.m4s", "video/b.m4s", "video/c.m4s")]
        self.assertEqual(prepare_cache.single_episode_root(self.root, files), path)

    def test_changed_cache_metadata(self):
        (self.root / "1.m4s").touch()
        before = webui_jobs.media_key(self.root)
        (self.root / "videoInfo.json").write_text("{}", encoding="utf8")
        self.assertNotEqual(before, webui_jobs.media_key(self.root))

    def test_secret_not_in_new_history(self):
        raw = "https://example.org/a.mp4?sig=TESTMARK#TESTMARK"
        job = webui.Job("batch", [raw, {"url": raw, "item": "2"}], False, True)
        job.log("source " + raw)
        job.progress["frames"]["stage"] = raw
        job.results = [{"ok": False, "title": raw, "error": raw}]
        store = webui_jobs.JobStore(self.root / "jobs.db")
        with mock.patch.object(webui, "STORE", store):
            webui.persist_job(job, force=True)
            job.finish("error", raw)
            webui.persist_job(job, force=True)
        self.assertTrue(job.snapshot()["params"]["requires_url"])
        self.assertNotIn("TESTMARK", str(job.urls) + str(job.snapshot()) + webui_jobs.media_key(raw))
        with closing(sqlite3.connect(self.root / "jobs.db")) as conn:
            self.assertNotIn("TESTMARK", str(conn.execute("select * from jobs").fetchall()))

    def test_legacy_history_filtered_without_rewriting(self):
        raw = "https://example.org/a?access=TESTMARK"
        record = {"media_key": raw, "params": {"urls": [raw]}, "logs": [raw], "results": [{"title": raw}]}
        clean = webui_jobs.safe_history(record)
        self.assertNotIn("TESTMARK", str(clean))
        self.assertIn("TESTMARK", record["params"]["urls"][0])

    def test_legacy_export_only_writes_new_copy(self):
        db = self.root / "runs" / webui_jobs.DB_NAME
        store = webui_jobs.JobStore(db)
        raw = "https://example.org/a?secret=TESTMARK"
        store.upsert(dict(job_id="old", status="done", params=json.dumps({"urls": [raw]}),
                          media_key=raw, logs=json.dumps([raw])))
        store.media_set(raw, "old", "a")
        before = db.read_bytes()
        out = self.root / "export" / webui_jobs.DB_NAME
        self.assertEqual(webui_jobs.export_clean_history(db, out), 1)
        self.assertTrue(webui_jobs.JobStore(out).get("old")["params"]["requires_url"])
        self.assertNotIn(b"TESTMARK", out.read_bytes())
        self.assertIn(b"TESTMARK", before)
        self.assertEqual(db.read_bytes(), before)
        with self.assertRaises(FileExistsError):
            webui_jobs.export_clean_history(db, out)
        with self.assertRaises(ValueError):
            webui_jobs.export_clean_history(db, db)

    def test_returned_bili_id(self):
        url = "https://www.bilibili.com/video/BV1234567890"
        download.check_downloaded_part(url, {"id": "BV1234567890_p3"}, 3)
        with redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            download.check_downloaded_part(url, {"id": "BV1234567890_p2"}, 3)

    def test_bili_preserve_part(self):
        url = "https://www.bilibili.com/video/BV1234567890?p=2"
        clean = webui_jobs.safe_params({"urls": [url + "&token=TESTMARK"]})
        self.assertEqual(clean["urls"], [url])
        self.assertTrue(clean["requires_url"])
        self.assertNotEqual(webui_jobs.media_key(url), webui_jobs.media_key(url[:-1] + "3"))

    def test_bili_conflicting_part(self):
        url = "https://www.bilibili.com/video/BV1234567890?p=2"
        with self.assertRaises(ValueError):
            common.bili_part(url + "&p=3")
        for mode, source in [("multi", dict(url=url, item="3")),
                             ("batch", dict(urls=[dict(url=url, item="3")]))]:
            job, err = webui.validate_job_request(dict(mode=mode, want_frames=True,
                                                       want_transcript=False, **source))
            self.assertIsNone(job)
            self.assertIn("分 P", err)

    def test_one_service_per_runs_root(self):
        first = webui_jobs.acquire_runs_lock(self.root)
        try:
            with self.assertRaises(sqlite3.OperationalError):
                webui_jobs.acquire_runs_lock(self.root)
        finally:
            first.close()
        webui_jobs.acquire_runs_lock(self.root).close()

    def test_partial_and_empty(self):
        path = self.root / "transcript.txt"
        job = webui.Job("single", ["a"], True, True)
        job.results = [dict(ok=True, transcript_txt=str(path), frames_error="decode")]
        for content, state, status in [("text", "succeeded", "partial"), ("", "empty", "error")]:
            path.write_text(content, encoding="utf8")
            webui.annotate_artifact_status(job)
            self.assertEqual(job.results[0]["artifacts"]["transcript"]["status"], state)
            self.assertEqual(webui.summarize_artifact_status(job)[0], status)

    def test_keyword_out_of_range(self):
        report = webui.build_keyword_report([dict(start=t, end=t, text="abc")
                                             for t in [1, 8, 8.1]], ["abc"], 8)
        self.assertEqual(report["sampled_count"], 1)
        self.assertEqual([h["reason"] for h in report["hits"]], ["pending", "out_of_range", "out_of_range"])

    def test_pdf_failed_write_keeps_existing_file(self):
        folder = self.root / "frames"
        folder.mkdir()
        (folder / "frames.json").write_text('[{"file":"a.jpg","t":1}]', encoding="utf8")
        out = self.root / "frames.pdf"
        out.write_bytes(b"previous")
        with mock.patch.object(make_frames_pdf, "read_frames", return_value=([{}], 0)), \
                mock.patch.object(make_frames_pdf, "build_pdf", side_effect=OSError("disk full")) as build, \
                self.assertRaises(OSError):
            make_frames_pdf.build_from_run_dir(self.root, out)
        build.assert_called_once()
        self.assertEqual(out.read_bytes(), b"previous")
        self.assertFalse(list(self.root.glob(".pdf-*.tmp")))

    def test_restore_copy_failure_keeps_index(self):
        index = self.root / "frames" / "frames.json"
        index.parent.mkdir()
        (index.parent / "a.jpg").write_bytes(b"source")
        (self.root / "关键帧").mkdir()
        raw = b'[{"file":"a.jpg","dropped":true}]'
        index.write_bytes(raw)
        with mock.patch.object(webui.shutil, "copy2", side_effect=OSError("disk full")):
            self.assertFalse(webui.dedup_restore(self.root, "a.jpg")["ok"])
        self.assertEqual(index.read_bytes(), raw)
        self.assertFalse(list((self.root / "关键帧").iterdir()))

    def test_restore_missing_original_keeps_index(self):
        index = self.root / "frames" / "frames.json"
        index.parent.mkdir()
        raw = b'[{"file":"a.jpg","dropped":true}]'
        index.write_bytes(raw)
        self.assertFalse(webui.dedup_restore(self.root, "a.jpg")["ok"])
        self.assertEqual(index.read_bytes(), raw)

    def test_subtitle_silence(self):
        segs = transcribe.dedup_cues([(1, 2, ["abc"]), (61, 62, ["abc"])])
        self.assertEqual([(s["start"], s["end"]) for s in segs], [(1, 2), (61, 62)])

    def test_visual_cue_coverage(self):
        segs = [dict(start=1, end=2, text="开场白"), dict(start=8, end=9, text="请看图")]
        for data in (segs, segs[1:]):
            unit = review.prepare_units(data, [{"t": 1}, {"t": 5}], 10, 10, 20)[0]
            self.assertTrue(unit["signals"]["needs_attention"])

    def test_empty_model_folder_is_not_cached(self):
        model = self.root / "models--Systran--faster-whisper-small"
        (model / "refs").mkdir(parents=True)
        (model / "refs" / "main").write_text("revision", encoding="utf8")
        snap = model / "snapshots" / "revision"
        snap.mkdir(parents=True)
        with mock.patch.dict(os.environ, HF_HUB_CACHE=str(self.root)):
            incomplete = []
            self.assertNotIn("small", webui._model_cache(incomplete))
            self.assertEqual(incomplete, ["small"])
            for name in ("model.bin", "config.json", "tokenizer.json", "vocabulary.txt"):
                (snap / name).write_bytes(b"x")
            self.assertIn("small", webui._model_cache())
