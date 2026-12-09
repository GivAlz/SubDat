COHERE_ASR_DIR ?= ../../vendor/cohere-asr.c
DIARIZER_DIR ?= ../common/Sources/CRtsubsDiarizer

CC ?= cc
CFLAGS ?= -O3 -Wall -Wextra -std=c11
CPPFLAGS += -D_POSIX_C_SOURCE=200809L -I$(COHERE_ASR_DIR) -I$(DIARIZER_DIR)/include
BLAS_CFLAGS ?= $(shell pkg-config --cflags openblas 2>/dev/null)
BLAS_LIBS ?= $(shell pkg-config --libs openblas 2>/dev/null || echo -lopenblas)
OMP_FLAGS ?= $(shell printf '\043include <omp.h>\nint main(void){return omp_get_max_threads();}\n' | \
                     $(CC) -x c -fopenmp - -o /dev/null 2>/dev/null && echo -fopenmp)

CUDA_HOME ?= /usr/local/cuda
NVCC ?= $(CUDA_HOME)/bin/nvcc
ROCM_PATH ?= /opt/rocm
HIPCC ?= $(ROCM_PATH)/bin/hipcc

.PHONY: all blas cuda rocm metal clean

all: blas

build:
	mkdir -p $@

build/rtsubs_server.o: rtsubs_server.c $(COHERE_ASR_DIR)/cohere_asr.h $(DIARIZER_DIR)/include/diarizer.h | build
	$(CC) $(CPPFLAGS) $(CFLAGS) -c $< -o $@

build/diarizer.o: $(DIARIZER_DIR)/diarizer.c $(DIARIZER_DIR)/include/diarizer.h $(DIARIZER_DIR)/onnxruntime_c_api.h | build
	$(CC) $(CPPFLAGS) $(CFLAGS) -c $< -o $@

blas: build/rtsubs_server.o build/diarizer.o
	$(MAKE) -C $(COHERE_ASR_DIR) libcohere_asr.a
	$(CC) $(LDFLAGS) build/rtsubs_server.o build/diarizer.o $(COHERE_ASR_DIR)/libcohere_asr.a $(BLAS_LIBS) $(OMP_FLAGS) -lm -lpthread -ldl -o rtsubs-server

cuda: build/rtsubs_server.o build/diarizer.o
	$(MAKE) -C $(COHERE_ASR_DIR) libcohere_asr_cuda.a
	$(NVCC) build/rtsubs_server.o build/diarizer.o $(COHERE_ASR_DIR)/libcohere_asr_cuda.a -lcublas -lm -lpthread -ldl -o rtsubs-server-cuda

rocm: build/rtsubs_server.o build/diarizer.o
	$(MAKE) -C $(COHERE_ASR_DIR) libcohere_asr_rocm.a
	$(HIPCC) build/rtsubs_server.o build/diarizer.o $(COHERE_ASR_DIR)/libcohere_asr_rocm.a -lrocblas -lm -lpthread -ldl -o rtsubs-server-rocm

metal: build/rtsubs_server.o build/diarizer.o
	$(MAKE) -C $(COHERE_ASR_DIR) libcohere_asr_metal.a
	$(CC) build/rtsubs_server.o build/diarizer.o $(COHERE_ASR_DIR)/libcohere_asr_metal.a -framework Foundation -framework Metal -lm -lpthread -ldl -o rtsubs-server-metal

clean:
	rm -rf build rtsubs-server rtsubs-server-cuda rtsubs-server-rocm rtsubs-server-metal
