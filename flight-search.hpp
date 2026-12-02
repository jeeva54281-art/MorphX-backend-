#pragma once

#include <functional>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include <json.hpp>

namespace morphx::flights {

using Json = nlohmann::json;
using Parameters = std::vector<std::pair<std::string, std::string>>;

struct HttpResponse {
    long status;
    std::string body;
};

using Fetch = std::function<HttpResponse(const Parameters&)>;

Json parseJson(std::string_view input);
HttpResponse fetchFromSerpApi(const Parameters& parameters);
Json searchFlights(const Json& input, std::string_view apiKey, const Fetch& fetch);

}  // namespace morphx::flights
