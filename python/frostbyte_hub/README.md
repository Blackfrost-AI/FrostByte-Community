# frostbyte-hub

Drop-in Python shim for `huggingface_hub`, `transformers`, and `vLLM`.

When `HF_HUB_ENABLE_FROSTBYTE=1` (or `frostbyte_hub.enable()`) is set, calls to `huggingface_hub.hf_hub_download(...)` first check your local FrostByte library inventory. If FrostByte has already downloaded and verified that exact repository file, `frostbyte-hub` hands it back immediately (or zero-copy hardlinks it into `local_dir`) without re-downloading gigabytes over HTTP.

## Usage

```python
import frostbyte_hub
frostbyte_hub.enable()

from huggingface_hub import hf_hub_download
path = hf_hub_download("Qwen/Qwen3-8B-GGUF", "Qwen3-8B-Q4_K_M.gguf")
```

Or auto-enable via environment variable:

```bash
export HF_HUB_ENABLE_FROSTBYTE=1
python -c "import frostbyte_hub; from huggingface_hub import hf_hub_download; ..."
```
