from core.intent_parser import IntentParser
from brain.self_correction import SelfCorrectionEngine
from tools.file_manager import FileManager

class Orchestrator:
    def __init__(self):
        self.parser = IntentParser()
        self.corrector = SelfCorrectionEngine()
        self.file_manager = FileManager()

    def process_command(self, command: str):
        intent = self.parser.parse(command)
        print(f"Detected Intent: {intent}")
        
        # Execution logic based on intent
        result = ""
        if intent == "WRITE_FILE":
            # For prototype, we use a hardcoded path
            result = self.file_manager.write_file("output.txt", "Hello from the Orchestrator!")
        elif intent == "READ_FILE":
            result = self.file_manager.read_file("output.txt")
        else:
            result = f"Executed {intent} action"
        
        # Run through self-correction
        validated_result = self.corrector.validate(result)
        return validated_result
