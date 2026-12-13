COHERE_ASR_DIR ?= ../../vendor/cohere-asr.c
DIARIZER_DIR ?= ../common/Sources/CSubdatDiarizer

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

build/subdat_server.o: subdat_server.c $(COHERE_ASR_DIR)/cohere_asr.h $(DIARIZER_DIR)/include/diarizer.h | build
	$(CC) $(CPPFLAGS) $(CFLAGS) -c $< -o $@

build/diarizer.o: $(DIARIZER_DIR)/diarizer.c $(DIARIZER_DIR)/include/diarizer.h $(DIARIZER_DIR)/onnxruntime_c_api.h | build
	$(CC) $(CPPFLAGS) $(CFLAGS) -c $< -o $@

blas: build/subdat_server.o build/diarizer.o
	$(MAKE) -C $(COHERE_ASR_DIR) libcohere_asr.a
	$(CC) $(LDFLAGS) build/subdat_server.o build/diarizer.o $(COHERE_ASR_DIR)/libcohere_asr.a $(BLAS_LIBS) $(OMP_FLAGS) -lm -lpthread -ldl -o subdat-server

cuda: build/subdat_server.o build/diarizer.o
	$(MAKE) -C $(COHERE_ASR_DIR) libcohere_asr_cuda.a
	$(NVCC) build/subdat_server.o build/diarizer.o $(COHERE_ASR_DIR)/libcohere_asr_cuda.a -lcublas -lm -lpthread -ldl -o subdat-server-cuda

rocm: build/subdat_server.o build/diarizer.o
	$(MAKE) -C $(COHERE_ASR_DIR) libcohere_asr_rocm.a
	$(HIPCC) build/subdat_server.o build/diarizer.o $(COHERE_ASR_DIR)/libcohere_asr_rocm.a -lrocblas -lm -lpthread -ldl -o subdat-server-rocm

metal: build/subdat_server.o build/diarizer.o
	$(MAKE) -C $(COHERE_ASR_DIR) libcohere_asr_metal.a
	$(CC) build/subdat_server.o build/diarizer.o $(COHERE_ASR_DIR)/libcohere_asr_metal.a -framework Foundation -framework Metal -lm -lpthread -ldl -o subdat-server-metal

clean:
	rm -rf build subdat-server subdat-server-cuda subdat-server-rocm subdat-server-metal
