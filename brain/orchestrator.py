from core.intent_parser import IntentParser
from brain.self_correction import SelfCorrectionEngine

class Orchestrator:
    def __init__(self):
        self.parser = IntentParser()
        self.corrector = SelfCorrectionEngine()

    def process_command(self, command: str):
        intent = self.parser.parse(command)
        print(f"Detected Intent: {intent}")
        
        # Placeholder for execution logic
        result = f"Executed {intent} action"
        
        # Run through self-correction
        validated_result = self.corrector.validate(result)
        return validated_result
