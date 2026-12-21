# ClusterFuzzLite's build image (https://google.github.io/clusterfuzzlite/) - by digest, so a rebuild uses the same
# bytes (ADR 0018); Dependabot proposes each new one.
FROM gcr.io/oss-fuzz-base/base-builder-python@sha256:4b1ece46fb65c8cf16b8bcb5231bdc7b07f81f842efe9cc3fa9f451501b8e5d6
COPY . $SRC/queryapigate
WORKDIR $SRC/queryapigate
COPY .clusterfuzzlite/build.sh $SRC/
