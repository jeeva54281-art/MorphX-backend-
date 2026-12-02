#include "flight-search.hpp"

#include <curl/curl.h>

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <map>
#include <memory>
#include <stdexcept>

namespace morphx::flights {
namespace {

using namespace std::chrono;

struct FlightError : std::runtime_error {
    int status;

    FlightError(int status, const char* message) : std::runtime_error(message), status(status) {}
};

constexpr auto inconclusive = "The flight search service could not complete this search. Try again.";
const std::map<std::string, int> cabinCodes{
    {"economy", 1}, {"premium economy", 2}, {"business", 3}, {"first class", 4}, {"first", 4}
};

const Json& field(const Json& object, std::string_view key) {
    static const Json missing = nullptr;
    const auto value = object.find(key);
    return value == object.end() ? missing : *value;
}

const Json& array(const Json& value) {
    static const Json empty = Json::array();
    return value.is_array() ? value : empty;
}

Json stringField(const Json& object, std::string_view key) {
    const auto& value = field(object, key);
    return value.is_string() ? value : Json(nullptr);
}

std::string stringValue(const Json& value, std::string_view fallback = "") {
    return value.is_string() ? value.get<std::string>() : std::string(fallback);
}

std::string trim(std::string_view value) {
    constexpr auto whitespace = " \t\r\n\v\f";
    const auto start = value.find_first_not_of(whitespace);
    if (start == std::string_view::npos) return {};
    return std::string(value.substr(start, value.find_last_not_of(whitespace) - start + 1));
}

std::string upper(std::string value) {
    for (auto& ch : value) if (ch >= 'a' && ch <= 'z') ch -= 'a' - 'A';
    return value;
}

std::string lower(std::string value) {
    for (auto& ch : value) if (ch >= 'A' && ch <= 'Z') ch += 'a' - 'A';
    return value;
}

bool code(std::string_view value, std::size_t length, char first, char last) {
    return value.size() == length && std::ranges::all_of(value, [=](char ch) { return ch >= first && ch <= last; });
}

bool digits(std::string_view value) {
    return std::ranges::all_of(value, [](char ch) { return ch >= '0' && ch <= '9'; });
}

unsigned number(std::string_view digits) {
    unsigned result = 0;
    for (char digit : digits) result = result * 10 + (digit - '0');
    return result;
}

bool validDate(std::string_view value) {
    if (value.size() != 10 || value[4] != '-' || value[7] != '-') return false;
    const auto yyyy = value.substr(0, 4);
    const auto mm = value.substr(5, 2);
    const auto dd = value.substr(8, 2);
    if (!digits(yyyy) || !digits(mm) || !digits(dd)) return false;
    return year_month_day{year(static_cast<int>(number(yyyy))), month(number(mm)), day(number(dd))}.ok();
}

std::string isoDate(sys_days time) {
    const year_month_day date{time};
    char value[16];
    std::snprintf(value, sizeof(value), "%04d-%02u-%02u", int(date.year()), unsigned(date.month()), unsigned(date.day()));
    return value;
}

bool wholeNumberIn(const Json& value, double min, double max) {
    if (!value.is_number()) return false;
    const double n = value.get<double>();
    return n >= min && n <= max && std::trunc(n) == n;
}

Json nonnegative(const Json& value) {
    return value.is_number() && value.get<double>() >= 0 ? value : Json(nullptr);
}

Json validateQuery(const Json& input) {
    if (!input.is_object()) throw FlightError(400, "Provide a flight search.");
    const auto origin = upper(trim(stringValue(field(input, "origin"))));
    const auto destination = upper(trim(stringValue(field(input, "destination"))));
    if (!code(origin, 3, 'A', 'Z') || !code(destination, 3, 'A', 'Z') || origin == destination) {
        throw FlightError(400, "Choose two different airports using their three-letter codes.");
    }
    const auto departureDate = stringValue(field(input, "departureDate"));
    const auto& returnDate = field(input, "returnDate");
    // Include today's local date in time zones as far west as UTC−12.
    const auto earliest = isoDate(floor<days>(system_clock::now() - hours(12)));
    if (!validDate(departureDate) || departureDate < earliest) {
        throw FlightError(400, "Choose a valid departure date today or later.");
    }
    if (!returnDate.is_null() && (!validDate(stringValue(returnDate)) || stringValue(returnDate) < departureDate)) {
        throw FlightError(400, "Choose a return date on or after departure.");
    }

    const Json travelers = input.contains("travelers") ? input.at("travelers") : Json(1);
    if (!wholeNumberIn(travelers, 1, 9)) throw FlightError(400, "Choose 1 to 9 adult travelers.");
    const auto& cabinValue = field(input, "cabin");
    const auto cabin = cabinValue.is_null() ? "economy" : lower(trim(stringValue(cabinValue)));
    if (!cabinCodes.contains(cabin)) throw FlightError(400, "Choose a supported cabin class.");
    const auto& currencyValue = field(input, "currency");
    const auto& marketValue = field(input, "market");
    const auto currency = currencyValue.is_null() ? "INR" : upper(stringValue(currencyValue));
    const auto market = marketValue.is_null() ? "in" : lower(stringValue(marketValue));
    if (!code(currency, 3, 'A', 'Z') || !code(market, 2, 'a', 'z')) {
        throw FlightError(400, "Use a three-letter currency code and a two-letter market code.");
    }

    Json query = {
        {"origin", origin}, {"destination", destination}, {"departureDate", departureDate}, {"returnDate", returnDate},
        {"travelers", travelers.get<int>()}, {"cabin", cabin}, {"currency", currency}, {"market", market}
    };
    if (input.contains("maxStops")) {
        const auto& stops = input.at("maxStops");
        if (!wholeNumberIn(stops, 0, 2)) throw FlightError(400, "Maximum stops must be 0, 1, or 2.");
        query["maxStops"] = stops.get<int>();
    }
    if (input.contains("departureToken")) {
        const auto token = stringValue(input.at("departureToken"));
        if (returnDate.is_null() || token.empty() || token.size() > 8192) {
            throw FlightError(400, "Select an outbound flight for this round trip.");
        }
    }
    return query;
}

Json googleLink(const Json& value) {
    const auto link = stringValue(value);
    constexpr std::string_view prefix = "https://www.google.com/travel/flights";
    if (link.starts_with(prefix) && (link.size() == prefix.size() ||
        std::string_view("/?#").find(link[prefix.size()]) != std::string_view::npos)) return link;
    return nullptr;
}

Json airport(const Json& port) {
    const auto id = stringField(port, "id");
    auto time = stringValue(field(port, "time"));
    if (id.is_null() || time.size() != 16 || time[10] != ' ' || time[13] != ':') return nullptr;
    const std::string_view date(time.data(), 10);
    const std::string_view hour(time.data() + 11, 2);
    const std::string_view minute(time.data() + 14, 2);
    if (!validDate(date) || !digits(hour) || !digits(minute) || number(hour) > 23 || number(minute) > 59) return nullptr;
    time[10] = 'T';
    return {{"code", id}, {"name", stringField(port, "name")}, {"localTime", time}};
}

Json flightOption(const Json& option) {
    auto segments = Json::array();
    auto airlines = Json::array();
    for (const auto& segment : array(field(option, "flights"))) {
        const auto departure = airport(field(segment, "departure_airport"));
        const auto arrival = airport(field(segment, "arrival_airport"));
        if (departure.is_null() || arrival.is_null()) return nullptr;
        const auto airline = stringField(segment, "airline");
        if (!stringValue(airline).empty() && std::ranges::find(airlines, airline) == airlines.end()) airlines.push_back(airline);
        segments.push_back({
            {"departure", departure}, {"arrival", arrival}, {"airline", airline},
            {"flightNumber", stringField(segment, "flight_number")}, {"durationMinutes", nonnegative(field(segment, "duration"))},
            {"aircraft", stringField(segment, "airplane")}
        });
    }
    if (segments.empty()) return nullptr;

    auto layovers = Json::array();
    for (const auto& layover : array(field(option, "layovers"))) {
        if (!layover.is_object()) continue;
        layovers.push_back({
            {"airportCode", stringField(layover, "id")}, {"airportName", stringField(layover, "name")},
            {"durationMinutes", nonnegative(field(layover, "duration"))}, {"overnight", field(layover, "overnight") == true}
        });
    }
    const auto& emissions = field(option, "carbon_emissions");
    const auto grams = nonnegative(field(emissions, "this_flight"));
    const auto& difference = field(emissions, "difference_percent");
    Json carbon = grams.is_null() ? Json(nullptr) : Json{
        {"kgCO2e", grams.get<double>() / 1000}, {"differencePercent", difference.is_number() ? difference : Json(nullptr)}
    };
    return {
        {"departure", segments.front().at("departure")}, {"arrival", segments.back().at("arrival")}, {"airlines", airlines},
        {"durationMinutes", nonnegative(field(option, "total_duration"))}, {"stops", segments.size() - 1},
        {"segments", segments}, {"layovers", layovers}, {"price", nonnegative(field(option, "price"))},
        {"emissions", carbon}, {"departureToken", stringField(option, "departure_token")}
    };
}

Json priceInsights(const Json& insights) {
    if (!insights.is_object()) return nullptr;
    const auto level = stringValue(field(insights, "price_level"));
    const auto& range = array(field(insights, "typical_price_range"));
    auto history = Json::array();
    for (const auto& point : array(field(insights, "price_history"))) {
        if (!point.is_array() || point.size() != 2 || !wholeNumberIn(point[0], 1, 99'999'999'999.0)) continue;
        const auto price = nonnegative(point[1]);
        if (price.is_null()) continue;
        const sys_seconds time{seconds(point[0].get<long long>())};
        history.push_back({{"date", isoDate(floor<days>(time))}, {"price", price}});
    }
    return {
        {"lowestPrice", nonnegative(field(insights, "lowest_price"))},
        {"level", (level == "low" || level == "typical" || level == "high") ? Json(level) : Json(nullptr)},
        {"typicalRange", range.size() == 2 && !nonnegative(range[0]).is_null() && !nonnegative(range[1]).is_null() ? range : Json(nullptr)},
        {"history", history}
    };
}

Json normalizeFlights(const Json& options, Json& cheapest) {
    auto flights = Json::array();
    for (const auto& option : array(options)) {
        auto flight = flightOption(option);
        if (flight.is_null()) continue;
        const auto& price = flight.at("price");
        if (!price.is_null() && (cheapest.is_null() || price < cheapest)) cheapest = price;
        flights.push_back(std::move(flight));
    }
    return flights;
}

std::size_t receiveBody(char* data, std::size_t size, std::size_t count, void* target) noexcept {
    constexpr std::size_t limit = 16 * 1024 * 1024;
    auto& body = *static_cast<std::string*>(target);
    const auto bytes = size * count;
    if (bytes > limit - body.size()) return 0;
    try { body.append(data, bytes); }
    catch (...) { return 0; }
    return bytes;
}

}  // namespace

Json parseJson(std::string_view input) {
    return Json::parse(input, [](int depth, Json::parse_event_t, Json&) {
        if (depth > 64) throw std::runtime_error("JSON nesting exceeds the supported limit.");
        return true;
    });
}

HttpResponse fetchFromSerpApi(const Parameters& parameters) {
    const auto networkError = "Could not reach the flight search service. Try again.";
    const std::unique_ptr<CURL, decltype(&curl_easy_cleanup)> curl(curl_easy_init(), curl_easy_cleanup);
    if (!curl) throw FlightError(502, networkError);

    std::string url = "https://serpapi.com/search.json?";
    for (const auto& [name, value] : parameters) {
        const std::unique_ptr<char, decltype(&curl_free)> encoded(
            curl_easy_escape(curl.get(), value.c_str(), static_cast<int>(value.size())), curl_free);
        if (!encoded) throw FlightError(502, networkError);
        url += name + '=' + encoded.get() + '&';
    }
    url.pop_back();

    HttpResponse response{};
    curl_easy_setopt(curl.get(), CURLOPT_URL, url.c_str());
    curl_easy_setopt(curl.get(), CURLOPT_TIMEOUT_MS, 45'000L);
    curl_easy_setopt(curl.get(), CURLOPT_CONNECTTIMEOUT_MS, 10'000L);
    curl_easy_setopt(curl.get(), CURLOPT_NOSIGNAL, 1L);
    curl_easy_setopt(curl.get(), CURLOPT_FOLLOWLOCATION, 0L);
    curl_easy_setopt(curl.get(), CURLOPT_ACCEPT_ENCODING, "");
    curl_easy_setopt(curl.get(), CURLOPT_WRITEFUNCTION, receiveBody);
    curl_easy_setopt(curl.get(), CURLOPT_WRITEDATA, &response.body);
    const auto result = curl_easy_perform(curl.get());
    if (result == CURLE_OPERATION_TIMEDOUT) throw FlightError(504, "Flight search took too long. Try again.");
    if (result != CURLE_OK) throw FlightError(502, networkError);
    curl_easy_getinfo(curl.get(), CURLINFO_RESPONSE_CODE, &response.status);
    return response;
}

Json searchFlights(const Json& input, std::string_view apiKey, const Fetch& fetch) {
    try {
        const auto query = validateQuery(input);
        const auto key = trim(apiKey);
        if (key.empty()) throw FlightError(503, "Flight search is unavailable until the server is configured.");
        const auto token = stringValue(field(input, "departureToken"));
        const auto& returnDate = query.at("returnDate");
        Parameters parameters = {
            {"engine", "google_flights"}, {"api_key", key}, {"hl", "en"}, {"gl", query.at("market")},
            {"currency", query.at("currency")}, {"type", returnDate.is_null() ? "2" : "1"},
            {"departure_id", query.at("origin")}, {"arrival_id", query.at("destination")}, {"outbound_date", query.at("departureDate")},
            {"adults", std::to_string(query.at("travelers").get<int>())},
            {"travel_class", std::to_string(cabinCodes.at(query.at("cabin").get<std::string>()))}, {"deep_search", "true"}
        };
        if (!returnDate.is_null()) parameters.emplace_back("return_date", returnDate.get<std::string>());
        if (query.contains("maxStops")) parameters.emplace_back("stops", std::to_string(query.at("maxStops").get<int>() + 1));
        if (!token.empty()) parameters.emplace_back("departure_token", token);

        const auto [status, body] = fetch(parameters);
        if (status == 401 || status == 403 || status == 429) throw FlightError(503, "The flight search service is currently unavailable.");
        if (status < 200 || status >= 300) throw FlightError(502, inconclusive);
        const auto payload = parseJson(body);
        if (!payload.is_object()) throw FlightError(502, "The flight search service returned an invalid response. Try again.");
        const auto& metadata = field(payload, "search_metadata");
        const auto& providerError = field(payload, "error");
        const auto error = lower(stringValue(providerError));
        const bool noResults = error.starts_with("google hasn't returned any results") ||
            error.starts_with("google hasn't returned results") || error.starts_with("google flights hasn't returned any results") ||
            error.starts_with("google flights hasn't returned results") || error.starts_with("no flights found") ||
            error.starts_with("no flights were found");
        const bool failed = providerError.is_string() ? !error.empty() : !providerError.is_null();
        if (!noResults && (failed || field(metadata, "status") != "Success")) {
            throw FlightError(502, inconclusive);
        }

        Json cheapest = nullptr;
        const auto bestFlights = normalizeFlights(field(payload, "best_flights"), cheapest);
        const auto otherFlights = normalizeFlights(field(payload, "other_flights"), cheapest);
        return {{"result", {
            {"source", "google_flights"}, {"query", query}, {"leg", token.empty() ? "outbound" : "return"},
            {"bestFlights", bestFlights}, {"otherFlights", otherFlights}, {"cheapestPrice", cheapest},
            {"priceInsights", priceInsights(field(payload, "price_insights"))}, {"googleFlightsUrl", googleLink(field(metadata, "google_flights_url"))}
        }}};
    } catch (const FlightError& error) {
        return {{"status", error.status}, {"error", error.what()}};
    } catch (const std::exception&) {
        return {{"status", 502}, {"error", inconclusive}};
    }
}

}  // namespace morphx::flights
