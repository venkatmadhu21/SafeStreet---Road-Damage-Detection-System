# Import PyTorch - the deep learning framework used for our neural network model
import torch
# Import neural network modules from PyTorch
import torch.nn as nn
# Import image transformation utilities
import torchvision.transforms as transforms
# Import PIL (Python Imaging Library)
from PIL import Image, ImageOps
import numpy as np
# Import sys and os for system operations
import sys
import os

# Define the model architecture matching the saved road.pth file
# The error confirmed this is the architecture in the file (conv_layers, fc_layers)
class RoadClassifierCNN(nn.Module):
    def __init__(self, in_features):
        super(RoadClassifierCNN, self).__init__()
        self.conv_layers = nn.Sequential(
            nn.Conv2d(3, 32, kernel_size=3, padding=1),
            nn.ReLU(),
            nn.MaxPool2d(2),
            nn.Conv2d(32, 64, kernel_size=3, padding=1),
            nn.ReLU(),
            nn.MaxPool2d(2),
            nn.Conv2d(64, 128, kernel_size=3, padding=1),
            nn.ReLU(),
            nn.MaxPool2d(2),
            nn.Conv2d(128, 256, kernel_size=3, padding=1),
            nn.ReLU(),
            nn.MaxPool2d(2)
        )
        self.fc_layers = nn.Sequential(
            nn.Flatten(),
            nn.Linear(in_features, 512),
            nn.ReLU(),
            nn.Dropout(0.5),
            nn.Linear(512, 2)  # Output 2 classes: Not Road (0) and Road (1)
        )

    def forward(self, x):
        x = self.conv_layers(x)
        x = x.view(x.size(0), -1)
        x = self.fc_layers(x)
        return x

# Set up the device
device = torch.device("cuda" if torch.cuda.is_available() else "cpu")

# Helper function to calculate input features for the fully connected layer
def get_in_features():
    with torch.no_grad():
        dummy_input = torch.randn(1, 3, 128, 128)
        # Initialize with dummy in_features=1 since conv_layers doesn't use it
        model_temp = RoadClassifierCNN(1)
        conv_out = model_temp.conv_layers(dummy_input)
        return conv_out.view(1, -1).size(1)

# Construct the path to the saved model file
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from huggingface_integration import get_model_path  # local weights or Hugging Face download

model_path = get_model_path("road_classifier")

# Initialize and load the model
try:
    # Calculate in_features dynamically
    in_features = get_in_features()
    
    # Initialize model
    model = RoadClassifierCNN(in_features).to(device)
    
    # Load weights
    if os.path.exists(model_path):
        model.load_state_dict(torch.load(model_path, map_location=device))
        model.eval()
    else:
        print(f"Error: Model file '{model_path}' not found!")
        sys.exit(1)
except Exception as e:
    print(f"Error loading model: {e}")
    sys.exit(1)

# Define the image transformation pipeline
# Matches the training preprocessing
transform = transforms.Compose([
    transforms.Resize((128, 128)),
    transforms.ToTensor(),
    transforms.Normalize(mean=[0.5, 0.5, 0.5], std=[0.5, 0.5, 0.5])
])

# Minimum road probability. Override with ROAD_THRESHOLD (0-1). The CNN scores plain gray surfaces
# very high, so degenerate images are rejected separately (see is_degenerate).
ROAD_THRESHOLD = float(os.environ.get("ROAD_THRESHOLD", "0.65"))


def is_degenerate(img):
    """True for images with (almost) no visual content: flat colours, gradients, pure noise.

    Real road photos have sky/markings/texture; their grayscale std is >= ~18 and mean horizontal
    gradient >= ~3 in the 256x256 thumbnail, while flat/gradient/noise images fall well below.
    """
    g = np.asarray(img.convert("L").resize((256, 256)), dtype=np.float32)
    # std of a heavily blurred copy ~ large-scale structure; std of the original ~ overall contrast
    contrast = g.std()
    edges = np.abs(np.diff(g, axis=1)).mean()
    # flat/noise: near-zero contrast. gradient: contrast high but almost no local edges.
    return contrast < 10 or edges < 1.5


# ---- Zero-shot CLIP road check (primary gate) ----
# The small CNN above is easily fooled by gray textures, so CLIP decides road vs not-road when it can load.
CLIP_MODEL_ID = os.environ.get("CLIP_MODEL_ID", "openai/clip-vit-base-patch32")
CLIP_THRESHOLD = float(os.environ.get("CLIP_THRESHOLD", "0.5"))
ROAD_PROMPTS = [
    "a photo of a road", "a photo of a street", "a photo of a highway",
    "a photo of an asphalt road surface", "a close-up photo of a damaged road with potholes",
    "a photo of cracked asphalt pavement", "a photo of a road with lane markings",
]
OTHER_PROMPTS = [
    "a photo of a concrete wall", "a photo of a floor inside a building", "a photo of a room interior",
    "a photo of a person", "a photo of an animal", "a photo of a building",
    "a photo of trees and nature", "a photo of the sky", "a photo of a car interior",
    "a photo of food", "a screenshot of a website or app", "a document or text on a page",
    "a plain background", "a photo of a sidewalk tile", "a photo of a desk or furniture",
    "a photo of a field or grass", "a photo of a beach or sand", "a photo of a water surface",
]
_clip = None


def _load_clip():
    global _clip
    if _clip is None:
        try:
            from transformers import CLIPModel, CLIPProcessor
            proc = CLIPProcessor.from_pretrained(CLIP_MODEL_ID)
            mdl = CLIPModel.from_pretrained(CLIP_MODEL_ID).to(device).eval()
            with torch.no_grad():
                t = proc(text=ROAD_PROMPTS + OTHER_PROMPTS, return_tensors="pt", padding=True).to(device)
                txt = mdl.get_text_features(**t)
                txt = txt if isinstance(txt, torch.Tensor) else txt.pooler_output
                txt = txt / txt.norm(dim=-1, keepdim=True)
            _clip = (proc, mdl, txt)
        except Exception as e:
            print(f"DEBUG: CLIP unavailable ({e}); falling back to CNN", file=sys.stderr)
            _clip = False
    return _clip or None


def clip_road_prob(img):
    """Probability (0-1) that img is a road, or None if CLIP could not be loaded."""
    c = _load_clip()
    if c is None:
        return None
    proc, mdl, txt = c
    with torch.no_grad():
        inp = proc(images=img, return_tensors="pt").to(device)
        f = mdl.get_image_features(**inp)
        f = f if isinstance(f, torch.Tensor) else f.pooler_output
        f = f / f.norm(dim=-1, keepdim=True)
        probs = (100.0 * f @ txt.T).softmax(dim=-1)[0]
    return probs[: len(ROAD_PROMPTS)].sum().item()


def predict_image(image_path):
    try:
        raw = Image.open(image_path).convert("RGB")

        # Plain / content-free images are never roads
        if is_degenerate(raw):
            print("DEBUG: degenerate image (flat/gradient/noise) -> Not a Road", file=sys.stderr)
            print("Not a Road (confidence: 0.9900)")
            return "Not a Road"

        clip_prob = clip_road_prob(raw)
        if clip_prob is not None:
            print(f"DEBUG: CLIP road prob: {clip_prob:.4f} (threshold {CLIP_THRESHOLD})", file=sys.stderr)
            if clip_prob >= CLIP_THRESHOLD:
                print(f"Road (confidence: {clip_prob:.4f})")
                return "Road"
            print(f"Not a Road (confidence: {1 - clip_prob:.4f})")
            return "Not a Road"

        # Fallback: CNN on the original + horizontally flipped view
        batch = torch.stack([transform(raw), transform(ImageOps.mirror(raw))]).to(device)
        with torch.no_grad():
            probs = torch.nn.functional.softmax(model(batch), dim=1).mean(dim=0)
            road_prob = probs[1].item()
            not_road_prob = probs[0].item()
            print(f"DEBUG: CNN road prob: {road_prob:.4f} (threshold {ROAD_THRESHOLD})", file=sys.stderr)
            if road_prob >= ROAD_THRESHOLD:
                print(f"Road (confidence: {road_prob:.4f})")
                return "Road"
            print(f"Not a Road (confidence: {not_road_prob:.4f})")
            return "Not a Road"

    except Exception as e:
        print(f"Error predicting image: {e}")
        return "Error"

def serve():
    """Long-lived worker: reads one image path per line from stdin, answers with the normal
    output followed by a '<<DONE>>' line. Loads the models once instead of once per request."""
    import io
    import contextlib
    _load_clip()
    real_out = sys.__stdout__
    for line in sys.stdin:
        path = line.strip()
        if not path:
            continue
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            if not os.path.exists(path):
                print(f"Error: Image file '{path}' not found!")
            else:
                result = predict_image(path)
                print(result)
        real_out.write(buf.getvalue() + "<<DONE>>\n")
        real_out.flush()


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "--serve":
        serve()
        sys.exit(0)
    # Check command line arguments
    if len(sys.argv) < 2:
        print("Usage: python predict.py <image_path>")
        sys.exit(1)

    image_path = sys.argv[1]
    
    if not os.path.exists(image_path):
        print(f"Error: Image file '{image_path}' not found!")
        sys.exit(1)

    # Run prediction
    result = predict_image(image_path)
    
    # Print final result for server capture (last line)
    print(result)
