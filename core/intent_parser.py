# Intent Parser Interface

class IntentParser:
    """
    Handles the transition from syntax-level understanding 
    to semantic-level intent.
    """
    def parse(self, input_text: str) -> dict:
        raise NotImplementedError("Subclasses must implement intent parsing.")
