"""Tests for deterministic FroggyImage training-data splitting."""
import tempfile
import unittest
from pathlib import Path

from PIL import Image
import torch
from torch.utils.data import TensorDataset

from train import (CaptionedImages, restore_checkpoint_rng, save_checkpoint, split_dataset)


class TrainingSplitTests(unittest.TestCase):
    def setUp(self):
        self.dataset = TensorDataset(torch.arange(20))

    def test_split_is_reproducible_and_disjoint(self):
        train_a, validation_a = split_dataset(self.dataset, 0.2, 123)
        train_b, validation_b = split_dataset(self.dataset, 0.2, 123)
        self.assertEqual(train_a.indices, train_b.indices)
        self.assertEqual(validation_a.indices, validation_b.indices)
        self.assertEqual(len(train_a), 16)
        self.assertEqual(len(validation_a), 4)
        self.assertFalse(set(train_a.indices) & set(validation_a.indices))

    def test_zero_fraction_disables_validation(self):
        train, validation = split_dataset(self.dataset, 0, 123)
        self.assertIs(train, self.dataset)
        self.assertIsNone(validation)

    def test_single_item_dataset_keeps_training_sample(self):
        dataset = TensorDataset(torch.arange(1))
        train, validation = split_dataset(dataset, 0.1, 123)
        self.assertEqual(len(train), 1)
        self.assertIsNone(validation)

    def test_invalid_fraction_is_rejected(self):
        with self.assertRaises(ValueError):
            split_dataset(self.dataset, 1.0, 123)

    def test_checkpoint_restores_torch_and_loader_rng_states(self):
        model = torch.nn.Linear(2, 2)
        optimizer = torch.optim.AdamW(model.parameters())
        loader_generator = torch.Generator().manual_seed(55)
        torch.manual_seed(99)
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "checkpoint.pt"
            save_checkpoint(path, model, optimizer, 7, 500, 64, 42, loader_generator)
            checkpoint = torch.load(path, map_location="cpu", weights_only=True)
            expected_torch = torch.rand(4)
            expected_loader = torch.rand(4, generator=loader_generator)

            torch.manual_seed(1)
            loader_generator.manual_seed(2)
            restore_checkpoint_rng(checkpoint, loader_generator)

            self.assertTrue(torch.equal(torch.rand(4), expected_torch))
            self.assertTrue(torch.equal(
                torch.rand(4, generator=loader_generator), expected_loader
            ))

    def test_captioned_dataset_excludes_exact_duplicate_files(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            image_path = root / "frog.png"
            Image.new("RGB", (32, 32), "green").save(image_path)
            (root / "frog-copy.png").write_bytes(image_path.read_bytes())
            dataset = CaptionedImages(root)
            self.assertEqual(len(dataset), 1)
            self.assertEqual(dataset.duplicates_removed, 1)


if __name__ == "__main__":
    unittest.main()
