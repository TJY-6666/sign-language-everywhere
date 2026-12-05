"""Resident MaDiS inference using the fine-tuned How2Sign weights."""
import gzip
import json
import os
from pathlib import Path
import sys
import time
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
os.chdir(ROOT)
sys.path[:0] = [str(ROOT / path) for path in ("tmp/madis-deps", "tmp/madis-src", "motion")]
os.environ["HF_HUB_OFFLINE"] = "1"
import numpy as np
import torch
from transformers import Qwen3Config, Qwen3ForCausalLM
from transformers.modeling_utils import no_init_weights
from mGPT.archs.madis import MaDiSLanguageModel
from mGPT.archs.mgpt_vq import VQVae
from hand_pose import load_hand_mean, absolute_hand_pose

assets = Path("tmp/madis-pilot-assets")
index = json.loads((assets/"index.json").read_text())
device = torch.device(os.environ.get("MADIS_DEVICE", "cuda"))


def load_module(module, prefix):
    state = module.state_dict()
    assert set(state) == {k[len(prefix):] for k in index if k.startswith(prefix)}, prefix
    for name, target in state.items():
        info = index[prefix+name]
        assert list(target.shape) == info["shape"]
        with gzip.open(assets/(info["id"]+".gz"),"rb") as f:
            dest = target.view(-1)
            for i in range(0,dest.numel(),1<<20):
                count = min(1<<20, dest.numel()-i)
                chunk = bytearray(f.read(4*count))
                assert len(chunk)==4*count
                dest[i:i+count].copy_(torch.frombuffer(chunk,dtype=torch.float32))
            assert not f.read(1)


def stats(name):
    data = torch.load(assets/(name+".pt"),weights_only=True,map_location="cpu")[36:]
    return torch.cat([data[:-20],data[-10:]]).numpy()


@torch.inference_mode()
def load_madis():
    torch.manual_seed(42)
    torch.set_num_threads(3)
    # The fine-tuned checkpoint supplies every backbone parameter. Initialize the
    # final vocabulary shape directly, avoiding a second base-weight download.
    def qwen(path):
        cfg = Qwen3Config.from_pretrained(path)
        cfg.vocab_size = index["lm.language_model.main_lm.embed_tokens.weight"]["shape"][0]
        with torch.device(device), no_init_weights():
            return Qwen3ForCausalLM(cfg)

    with patch.object(Qwen3ForCausalLM, "from_pretrained", side_effect=qwen):
        lm = MaDiSLanguageModel(str(assets/"qwen"), "lm_instruct", 96,192,192,
                                torch.zeros(96,512),torch.zeros(192,512),torch.zeros(192,512)).to(device).eval()
    load_module(lm, "lm.")
    decoders=[]
    for name,dim,ncode in (("vae",43,96),("hand_vae",45,192),("rhand_vae",45,192)):
        vae = VQVae(nfeats=dim,code_num=ncode,down_t=2)
        del vae.encoder
        vae.to(device).eval()
        load_module(vae,name+".")
        decoders.append(vae)
    mean,std=stats("mean"),stats("std")
    hand_mean=load_hand_mean("models/smplx/SMPLX_NEUTRAL.npz")
    @torch.inference_mode()
    def generate(text):
        start=time.perf_counter()
        gen=lm.generate_conditional([text],max_length=100)
        codes=[gen[k][0] for k in ("outputs_tokens","outputs_tokens_hand","outputs_tokens_rhand")]
        decoded=[v.decode(idx.clamp(0,v.code_num-1))[0] for v,idx in zip(decoders,codes)]
        length=max(len(x) for x in decoded)
        body,left,right=[torch.cat([x,x[-1:].expand(length-len(x),-1)]) for x in decoded]
        data=torch.cat([body[:,:30],left,right,body[:,30:]],dim=-1).cpu().numpy()*std+mean
        frames=absolute_hand_pose(data,hand_mean)
        assert frames.shape==(length,133) and 1 <= length <= 400
        clip=dict(model="MaDiS How2Sign",format="motion133",text=text,fps=20,
                  handPose="smplx-absolute",poseProfile="smplx-offsets",accuracyReviewed=False,frames=frames.tolist())
        clip["seconds"] = round(time.perf_counter()-start, 3)
        return clip, [x.tolist() for x in codes]
    return generate
