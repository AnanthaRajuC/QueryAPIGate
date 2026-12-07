# ClusterFuzzLite's build image (https://google.github.io/clusterfuzzlite/) - by digest, so a rebuild uses the same
# bytes (ADR 0018); Dependabot proposes each new one.
FROM gcr.io/oss-fuzz-base/base-builder-python@sha256:14e5e4959046013b03dd824d214812310842f5850604970781c59c7bdcb4082a
COPY . $SRC/queryapigate
WORKDIR $SRC/queryapigate
COPY .clusterfuzzlite/build.sh $SRC/
