from brain.orchestrator import Orchestrator

def main():
    print("--- FroggyAI Agent Prototype ---")
    print("Commands: 'write file', 'read file', 'exit'")
    agent = Orchestrator()
    
    while True:
        try:
            user_input = input("User > ").strip()
            if not user_input:
                continue
            if user_input.lower() in ['exit', 'quit']:
                print("Goodbye!")
                break
            
            response = agent.process_command(user_input)
            print(f"Agent > {response}\n")
        except KeyboardInterrupt:
            print("\nGoodbye!")
            break
        except Exception as e:
            print(f"An error occurred: {e}\n")

if __name__ == "__main__":
    main()
