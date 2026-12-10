"""Run the official SWE-bench harness (swebench.harness.run_evaluation) on Windows.

On Windows, Path.write_text translates "\n" to "\r\n", so the eval.sh and patch files the harness copies
into the Linux container get CRLF line endings and bash fails on them (every test then "fails", even for
the gold patch). Force "\n" for files written in text mode, then run the harness with the given args.

Usage: python scripts/swe/grade.py -d SWE-bench/SWE-bench_Verified -p predictions.jsonl -id RUN --max_workers 2
"""

import pathlib
import runpy

_write_text = pathlib.Path.write_text


def _write_text_lf(self, data, encoding=None, errors=None, newline=None):
    return _write_text(self, data, encoding=encoding, errors=errors, newline="\n" if newline is None else newline)


pathlib.Path.write_text = _write_text_lf
runpy.run_module("swebench.harness.run_evaluation", run_name="__main__", alter_sys=True)
