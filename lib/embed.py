"""Local JSON-lines embedding worker. No repository text leaves this process."""
import json
import sys
import torch
from sentence_transformers import SentenceTransformer

torch.set_num_threads(3)
model = SentenceTransformer(sys.argv[1], device="cpu", local_files_only=True)
model.max_seq_length = 384
print('{"ready":true}', flush=True)
for line in sys.stdin:
    request = json.loads(line)
    try:
        vectors = model.encode(request["texts"], batch_size=16, normalize_embeddings=True,
                               show_progress_bar=False)
        result = {"id": request["id"], "vectors": vectors.tolist()}
    except Exception:
        result = {"id": request["id"], "error": True}
    print(json.dumps(result, allow_nan=False, separators=(",", ":")), flush=True)
