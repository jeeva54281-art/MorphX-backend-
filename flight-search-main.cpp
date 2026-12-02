#include "flight-search.hpp"

#include <cstdlib>
#include <iostream>

int main() {
    using namespace morphx::flights;
    // MorphX sends one bounded JSON request over stdin and receives one JSON reply on stdout.
    constexpr std::size_t inputLimit = 300'000;
    std::string input(inputLimit + 1, '\0');
    std::cin.read(input.data(), input.size());
    input.resize(static_cast<std::size_t>(std::cin.gcount()));
    if (input.size() > inputLimit) {
        std::cout << Json{{"status", 413}, {"error", "Request is too large."}}.dump() << '\n';
        return 0;
    }
    Json query;
    try { query = parseJson(input); }
    catch (const std::exception&) {
        std::cout << Json{{"status", 400}, {"error", "Invalid flight search JSON."}}.dump() << '\n';
        return 0;
    }
    const char* key = std::getenv("SERPAPI_API_KEY");
    std::cout << searchFlights(query, key ? key : "", fetchFromSerpApi).dump() << '\n';
}
