#!/bin/bash
set -uxo pipefail
source /opt/miniconda3/bin/activate
conda activate testbed
cd /testbed
git config --global --add safe.directory /testbed
cd /testbed
git status
git show
git -c core.fileMode=false diff 0cbc46ac89b6f6a2cf949f2fd73c4c1175419db5
source /opt/miniconda3/bin/activate
conda activate testbed
python -m pip install --no-deps -e .
pip install 'pandas<2.0'

: '>>>>> Start Test Output'
pytest --continue-on-collection-errors -W default::DeprecationWarning -W default::pytest.PytestDeprecationWarning -n0 -rA  --color=no conftest.py dask/array/tests/test_array_core.py dask/array/tests/test_array_function.py dask/array/tests/test_atop.py dask/array/tests/test_cupy_core.py dask/array/tests/test_cupy_creation.py dask/array/tests/test_cupy_gufunc.py dask/array/tests/test_cupy_linalg.py dask/array/tests/test_cupy_percentile.py dask/array/tests/test_cupy_reductions.py dask/array/tests/test_cupy_routines.py dask/array/tests/test_cupy_sparse.py dask/array/tests/test_dispatch.py dask/array/tests/test_gufunc.py dask/array/tests/test_linalg.py dask/array/tests/test_masked.py dask/array/tests/test_overlap.py dask/array/tests/test_percentiles.py dask/array/tests/test_rechunk.py dask/array/tests/test_reductions.py dask/array/tests/test_routines.py dask/array/tests/test_slicing.py dask/dataframe/io/tests/test_csv.py dask/dataframe/io/tests/test_hdf.py dask/dataframe/io/tests/test_io.py dask/dataframe/io/tests/test_json.py dask/dataframe/io/tests/test_parquet.py dask/dataframe/tests/test_accessors.py dask/dataframe/tests/test_dataframe.py dask/dataframe/tests/test_groupby.py dask/dataframe/tests/test_numeric.py dask/dataframe/tests/test_utils_dataframe.py dask/tests/test_base.py dask/tests/test_cli.py dask/tests/test_compatibility.py dask/tests/test_config.py dask/tests/test_distributed.py dask/tests/test_highgraph.py dask/tests/test_spark_compat.py
: '>>>>> End Test Output'
