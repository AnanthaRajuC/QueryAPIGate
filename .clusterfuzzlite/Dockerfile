# ClusterFuzzLite's build image (https://google.github.io/clusterfuzzlite/) - by digest, so a rebuild uses the same
# bytes (ADR 0018); Dependabot proposes each new one.
FROM gcr.io/oss-fuzz-base/base-builder-python@sha256:519fa5a987e08af36052cb26ca80a0e6005b95b8c36acccf858b68a00b24bbd9
COPY . $SRC/queryapigate
WORKDIR $SRC/queryapigate
COPY .clusterfuzzlite/build.sh $SRC/
